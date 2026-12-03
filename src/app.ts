import crypto from "node:crypto";
import cookieSession from "cookie-session";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Config } from "./config.js";
import { hashOpaqueToken, type TokenVault } from "./crypto.js";
import type { GoogleIdentityProvider, RaftIdentityProvider } from "./identity.js";
import { buildManifest } from "./manifest.js";
import {
  grantScopes,
  type AgentSession,
  type DraftInput,
  type GmailAccount,
  type GmailGateway,
  type GrantScope,
  type RaftPrincipal,
  type Repository,
  type ScheduledEmail
} from "./types.js";

declare module "express-serve-static-core" {
  interface Request {
    agentSession?: AgentSession;
  }
}

interface AppDependencies {
  config: Config;
  repository: Repository;
  tokenVault: TokenVault;
  raftIdentity: RaftIdentityProvider;
  googleIdentity: GoogleIdentityProvider;
  gmail: GmailGateway;
  now?: () => Date;
  randomToken?: () => string;
  clientDistPath?: string;
}

const grantSchema = z.object({
  scopes: z.array(z.enum(grantScopes)).min(1).transform((items) => [...new Set(items)]),
  enabled: z.boolean().default(true)
});
const accessRequestSchema = z.object({
  ownerRef: z.string().min(20).max(4096),
  scopes: z.array(z.enum(grantScopes)).min(1).transform((items) => [...new Set(items)]),
  reason: z.string().trim().min(1).max(1000)
});
const accessDecisionSchema = z.object({
  accountIds: z.array(z.uuid()).min(1).max(20),
  scopes: z.array(z.enum(grantScopes)).min(1).transform((items) => [...new Set(items)])
});
const accessRequestIdSchema = z.object({ requestId: z.uuid() });

const accountSchema = z.object({ accountId: z.uuid() });
const operationSchema = z.string().min(8).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const addressSchema = z.email().max(320);
const draftInputSchema = z.object({
  accountId: z.uuid(),
  operationId: operationSchema,
  to: z.array(addressSchema).min(1).max(50),
  cc: z.array(addressSchema).max(50).optional(),
  subject: z.string().max(998).refine(noHeaderBreaks, "subject must not contain a line break"),
  bodyText: z.string().max(2_000_000),
  bodyHtml: z.string().max(2_000_000).optional(),
  threadId: z.string().min(1).max(256).optional()
});

const updateDraftSchema = draftInputSchema.extend({ draftId: z.string().min(1).max(256) });
const scheduledEmailCreateSchema = draftInputSchema.extend({
  scheduledFor: z.iso.datetime({ offset: true })
});
const scheduledEmailListSchema = z.object({ accountId: z.uuid() });
const scheduledEmailCancelSchema = z.object({ accountId: z.uuid(), scheduledEmailId: z.uuid() });

export function createApp(dependencies: AppDependencies) {
  const { config, repository, tokenVault, raftIdentity, googleIdentity, gmail } = dependencies;
  const now = dependencies.now ?? (() => new Date());
  const randomToken = dependencies.randomToken ?? (() => crypto.randomBytes(32).toString("base64url"));
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: "2.2mb" }));
  app.use(
    cookieSession({
      name: "raft_gmail",
      secret: config.SESSION_SECRET,
      httpOnly: true,
      sameSite: "lax",
      secure: config.APP_ORIGIN.startsWith("https://")
    })
  );

  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.get("/.well-known/raft-app-manifest.json", (_req, res) => res.json(buildManifest(config.APP_ORIGIN, config.RAFT_CLIENT_ID)));
  app.get("/.well-known/raft-agent-manifest.json", (_req, res) => res.json(buildManifest(config.APP_ORIGIN, config.RAFT_CLIENT_ID)));

  app.get("/auth/raft/login", (req, res) => {
    const state = randomToken();
    req.session = { raftLoginState: state };
    res.redirect(raftIdentity.setupUrl(`${config.APP_ORIGIN}/auth/raft/callback`, state));
  });

  app.get("/auth/raft/callback", asyncRoute(async (req, res) => {
    const code = requiredQuery(req, "code");
    const principal = await raftIdentity.exchange(code, `${config.APP_ORIGIN}/auth/raft/callback`);
    if (principal.type === "human") {
      const state = requiredQuery(req, "state");
      if (!req.session?.raftLoginState || state !== req.session.raftLoginState) {
        return sendError(res, 400, "INVALID_OAUTH_STATE", "Raft login state is missing or invalid.");
      }
      req.session = { principal, csrfToken: randomToken() };
      return res.redirect("/");
    }
    const token = randomToken();
    const expiresAt = new Date(now().getTime() + config.AGENT_SESSION_TTL_SECONDS * 1000).toISOString();
    await repository.putAgentSession({
      tokenHash: hashOpaqueToken(token),
      agentId: principal.id,
      agentName: principal.name,
      serverId: principal.serverId,
      expiresAt
    });
    req.session = { agentSessionToken: token };
    res.set("cache-control", "no-store");
    res.json({
      ok: true,
      agentSessionToken: token,
      tokenType: "service-local-agent-session",
      expiresAt,
      principal,
      rawRaftTokenExposed: false
    });
  }));

  app.delete("/api/agent/session", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const token = agentSessionToken(req);
    await repository.deleteAgentSession(hashOpaqueToken(token));
    if (agentSessionCookieToken(req) === token) req.session = null;
    res.json({ ok: true, result: { revoked: true } });
  }));

  app.get("/auth/google/start", requireHuman, (req, res) => {
    const state = randomToken();
    req.session = { ...req.session, googleOauthState: state };
    res.redirect(googleIdentity.authorizationUrl(state));
  });

  app.get("/auth/google/callback", requireHuman, asyncRoute(async (req, res) => {
    const code = requiredQuery(req, "code");
    const state = requiredQuery(req, "state");
    if (!req.session?.googleOauthState || state !== req.session.googleOauthState) {
      return sendError(res, 400, "INVALID_OAUTH_STATE", "Google OAuth state is missing or invalid.");
    }
    const principal = humanPrincipal(req);
    const connected = await googleIdentity.exchange(code);
    const account = await repository.upsertGmailAccount({
      ownerId: principal.id,
      serverId: principal.serverId,
      email: connected.email,
      encryptedRefreshToken: tokenVault.encrypt(connected.refreshToken)
    });
    await repository.appendAudit({
      actorType: "human",
      actorId: principal.id,
      serverId: principal.serverId,
      accountId: account.id,
      action: "gmail.account.connect",
      outcome: "succeeded"
    });
    req.session = { principal, csrfToken: req.session?.csrfToken ?? randomToken() };
    res.redirect("/?connected=1");
  }));

  app.get("/api/session", (req, res) => {
    const principal = req.session?.principal as RaftPrincipal | undefined;
    if (!principal) return sendError(res, 401, "SESSION_REQUIRED", "Login with Raft is required.");
    res.json({ ok: true, result: { principal, csrfToken: req.session?.csrfToken } });
  });

  app.get("/api/accounts", requireHuman, asyncRoute(async (req, res) => {
    const principal = humanPrincipal(req);
    const accounts = await repository.listGmailAccounts(principal.id, principal.serverId);
    res.json({ ok: true, result: accounts.map(publicAccount) });
  }));

  app.delete("/api/accounts/:accountId", requireHuman, requireCsrf, asyncRoute(async (req, res) => {
    const { accountId } = accountSchema.parse(req.params);
    const principal = humanPrincipal(req);
    const deleted = await repository.deleteGmailAccount(accountId, principal.id, principal.serverId);
    if (!deleted) return sendError(res, 404, "ACCOUNT_NOT_FOUND", "Gmail account not found.");
    await repository.appendAudit({
      actorType: "human",
      actorId: principal.id,
      serverId: principal.serverId,
      action: "gmail.account.disconnect",
      outcome: "succeeded"
    });
    res.json({ ok: true, result: { deleted: true } });
  }));

  app.get("/api/accounts/:accountId/grants", requireHuman, asyncRoute(async (req, res) => {
    const { accountId } = accountSchema.parse(req.params);
    const principal = humanPrincipal(req);
    const grants = await repository.listGrants(accountId, principal.id, principal.serverId);
    res.json({ ok: true, result: grants });
  }));

  app.get("/api/access-request-instructions", requireHuman, (req, res) => {
    const principal = humanPrincipal(req);
    const expiresAt = new Date(now().getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const ownerRef = signOwnerRef(
      { ownerId: principal.id, serverId: principal.serverId, expiresAt },
      config.SESSION_SECRET
    );
    const prompt = [
      "Request Gmail access from me in Raft Gmail.",
      `Use the gmail-access-request action with ownerRef ${ownerRef}.`,
      "Ask only for gmail.read, gmail.draft, and/or gmail.schedule, and explain why you need them.",
      `This request code expires ${expiresAt}. gmail.schedule can send only at a future scheduled time.`
    ].join(" ");
    res.json({ ok: true, result: { prompt, ownerRef, expiresAt } });
  });

  app.get("/api/access-requests", requireHuman, asyncRoute(async (req, res) => {
    const principal = humanPrincipal(req);
    const requests = await repository.listAccessRequests(principal.id, principal.serverId);
    res.json({ ok: true, result: requests });
  }));

  app.post("/api/access-requests/:requestId/approve", requireHuman, requireCsrf, asyncRoute(async (req, res) => {
    const { requestId } = accessRequestIdSchema.parse(req.params);
    const body = accessDecisionSchema.parse(req.body);
    const principal = humanPrincipal(req);
    const result = await repository.decideAccessRequest({
      requestId,
      ownerId: principal.id,
      serverId: principal.serverId,
      decision: "approved",
      accountIds: body.accountIds,
      scopes: body.scopes
    });
    await repository.appendAudit({
      actorType: "human",
      actorId: principal.id,
      serverId: principal.serverId,
      action: "gmail.access_request.approve",
      outcome: "succeeded",
      metadata: { requestId, accountIds: body.accountIds, scopes: body.scopes, agentId: result.request.agentId }
    });
    res.json({ ok: true, result });
  }));

  app.post("/api/access-requests/:requestId/deny", requireHuman, requireCsrf, asyncRoute(async (req, res) => {
    const { requestId } = accessRequestIdSchema.parse(req.params);
    const principal = humanPrincipal(req);
    const result = await repository.decideAccessRequest({
      requestId,
      ownerId: principal.id,
      serverId: principal.serverId,
      decision: "denied"
    });
    await repository.appendAudit({
      actorType: "human",
      actorId: principal.id,
      serverId: principal.serverId,
      action: "gmail.access_request.deny",
      outcome: "succeeded",
      metadata: { requestId, agentId: result.request.agentId }
    });
    res.json({ ok: true, result: result.request });
  }));

  app.put("/api/accounts/:accountId/grants/:agentId", requireHuman, requireCsrf, asyncRoute(async (req, res) => {
    const { accountId } = accountSchema.parse(req.params);
    const agentId = z.string().min(1).max(256).parse(req.params.agentId);
    const body = grantSchema.parse(req.body);
    const principal = humanPrincipal(req);
    const grant = await repository.updateGrant({
      accountId,
      agentId,
      ownerId: principal.id,
      serverId: principal.serverId,
      scopes: body.scopes,
      enabled: body.enabled
    });
    if (!grant) return sendError(res, 404, "GRANT_NOT_FOUND", "Agent grant not found.");
    await repository.appendAudit({
      actorType: "human",
      actorId: principal.id,
      serverId: principal.serverId,
      accountId,
      action: "gmail.grant.put",
      outcome: "succeeded",
      metadata: { agentId, scopes: body.scopes, enabled: body.enabled }
    });
    res.json({ ok: true, result: grant });
  }));

  app.post("/actions/gmail-accounts-list", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const session = req.agentSession!;
    const result = await repository.listAuthorizedAgentAccounts(session.agentId, session.serverId);
    await repository.appendAudit({
      actorType: "agent",
      actorId: session.agentId,
      serverId: session.serverId,
      action: "gmail.accounts.list",
      outcome: "succeeded",
      metadata: { accountCount: result.length }
    });
    res.json({ ok: true, result });
  }));

  app.post("/actions/gmail-access-request", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const body = accessRequestSchema.parse(req.body);
    const owner = verifyOwnerRef(body.ownerRef, config.SESSION_SECRET, now());
    const session = req.agentSession!;
    if (!owner || owner.serverId !== session.serverId) {
      return sendError(res, 400, "OWNER_REF_INVALID", "The access-request code is invalid or expired.");
    }
    const result = await repository.createAccessRequest({
      ownerId: owner.ownerId,
      serverId: owner.serverId,
      agentId: session.agentId,
      agentName: session.agentName,
      requestedScopes: body.scopes,
      reason: body.reason
    });
    await repository.appendAudit({
      actorType: "agent",
      actorId: session.agentId,
      serverId: session.serverId,
      action: "gmail.access_request.create",
      outcome: "succeeded",
      metadata: { requestId: result.id, requestedScopes: result.requestedScopes }
    });
    res.json({ ok: true, result });
  }));

  app.delete("/api/accounts/:accountId/grants/:agentId", requireHuman, requireCsrf, asyncRoute(async (req, res) => {
    const { accountId } = accountSchema.parse(req.params);
    const agentId = z.string().min(1).max(256).parse(req.params.agentId);
    const principal = humanPrincipal(req);
    const deleted = await repository.deleteGrant(accountId, agentId, principal.id, principal.serverId);
    if (!deleted) return sendError(res, 404, "GRANT_NOT_FOUND", "Agent grant not found.");
    await repository.appendAudit({
      actorType: "human",
      actorId: principal.id,
      serverId: principal.serverId,
      accountId,
      action: "gmail.grant.revoke",
      outcome: "succeeded",
      metadata: { agentId }
    });
    res.json({ ok: true, result: { deleted: true } });
  }));

  app.post("/actions/gmail-search", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const body = z.object({
      accountId: z.uuid(),
      query: z.string().min(1).max(2048),
      maxResults: z.number().int().min(1).max(100).default(25)
    }).parse(req.body);
    const context = await authorizeAgent(repository, req, body.accountId, "gmail.read");
    if (!context.ok) return sendError(res, context.status, context.code, context.message);
    const result = await gmail.search(tokenVault.decrypt(context.account.encryptedRefreshToken), body.query, body.maxResults);
    await succeededAudit(repository, req, body.accountId, "gmail.search", { resultCount: result.length });
    res.json({ ok: true, result });
  }));

  app.post("/actions/gmail-attachment-read", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const body = z.object({ accountId: z.uuid(), messageId: z.string().min(1).max(256), attachmentId: z.string().min(1).max(4096) }).parse(req.body);
    const context = await authorizeAgent(repository, req, body.accountId, "gmail.read");
    if (!context.ok) return sendError(res, context.status, context.code, context.message);
    const result = await gmail.readAttachment(tokenVault.decrypt(context.account.encryptedRefreshToken), body.messageId, body.attachmentId);
    await succeededAudit(repository, req, body.accountId, "gmail.attachment.read", { messageId: body.messageId, size: result.size });
    res.json({ ok: true, result });
  }));

  app.post("/actions/gmail-read", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const body = z.object({ accountId: z.uuid(), messageId: z.string().min(1).max(256) }).parse(req.body);
    const context = await authorizeAgent(repository, req, body.accountId, "gmail.read");
    if (!context.ok) return sendError(res, context.status, context.code, context.message);
    const result = await gmail.read(tokenVault.decrypt(context.account.encryptedRefreshToken), body.messageId);
    await succeededAudit(repository, req, body.accountId, "gmail.read", { messageId: body.messageId });
    res.json({ ok: true, result });
  }));

  app.post("/actions/gmail-draft-create", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const body = draftInputSchema.parse(req.body);
    const context = await authorizeAgent(repository, req, body.accountId, "gmail.draft");
    if (!context.ok) return sendError(res, context.status, context.code, context.message);
    await performDraftOperation({
      repository,
      gmail,
      tokenVault,
      req,
      res,
      account: context.account,
      action: "gmail.draft.create",
      operationId: body.operationId,
      request: body,
      invoke: (refreshToken, input) => gmail.createDraft(refreshToken, input)
    });
  }));

  app.post("/actions/gmail-draft-update", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const body = updateDraftSchema.parse(req.body);
    const context = await authorizeAgent(repository, req, body.accountId, "gmail.draft");
    if (!context.ok) return sendError(res, context.status, context.code, context.message);
    await performDraftOperation({
      repository,
      gmail,
      tokenVault,
      req,
      res,
      account: context.account,
      action: "gmail.draft.update",
      operationId: body.operationId,
      request: body,
      invoke: (refreshToken, input) => gmail.updateDraft(refreshToken, body.draftId, input)
    });
  }));

  app.post("/actions/gmail-scheduled-send-create", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const body = scheduledEmailCreateSchema.parse(req.body);
    const scheduledFor = new Date(body.scheduledFor);
    const context = await authorizeAgent(repository, req, body.accountId, "gmail.schedule");
    if (!context.ok) return sendError(res, context.status, context.code, context.message);
    const session = req.agentSession!;
    const requestHash = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const existing = await repository.getScheduledEmailByOperation(
      body.accountId,
      session.agentId,
      body.operationId
    );
    if (existing) return scheduledEmailReplayResponse(res, existing, requestHash);

    const minimum = now().getTime() + 60_000;
    const maximum = now().getTime() + 365 * 24 * 60 * 60 * 1000;
    if (scheduledFor.getTime() < minimum || scheduledFor.getTime() > maximum) {
      return sendError(
        res,
        400,
        "SCHEDULE_TIME_INVALID",
        "scheduledFor must be between 1 minute and 365 days in the future."
      );
    }
    const timestamp = now().toISOString();
    const begun = await repository.beginScheduledEmail({
      id: crypto.randomUUID(),
      accountId: body.accountId,
      agentId: session.agentId,
      serverId: session.serverId,
      operationId: body.operationId,
      requestHash,
      scheduledFor: scheduledFor.toISOString(),
      status: "preparing",
      createdAt: timestamp,
      updatedAt: timestamp
    });
    if (!begun.created) {
      return scheduledEmailReplayResponse(res, begun.email, requestHash);
    }

    const input: DraftInput = {
      to: body.to,
      ...(body.cc ? { cc: body.cc } : {}),
      subject: body.subject,
      bodyText: body.bodyText,
      ...(body.bodyHtml !== undefined ? { bodyHtml: body.bodyHtml } : {}),
      ...(body.threadId ? { threadId: body.threadId } : {})
    };
    let scheduled: ScheduledEmail;
    try {
      const draft = await gmail.createDraft(tokenVault.decrypt(context.account.encryptedRefreshToken), input);
      scheduled = await repository.completeScheduledEmailPreparation(
        begun.email.id,
        body.accountId,
        session.agentId,
        draft.id
      );
    } catch {
      await repository.completeScheduledEmailOutcomeUnknown(begun.email.id, "DRAFT_CREATE_OUTCOME_UNKNOWN");
      await repository.appendAudit({
        actorType: "agent",
        actorId: session.agentId,
        serverId: session.serverId,
        accountId: body.accountId,
        action: "gmail.scheduled_send.create",
        outcome: "failed",
        operationId: body.operationId,
        metadata: { scheduledEmailId: begun.email.id, outcomeUnknown: true }
      });
      return sendError(
        res,
        502,
        "OPERATION_OUTCOME_UNKNOWN",
        "The Gmail draft creation outcome is unknown. The service will not retry it automatically."
      );
    }
    await succeededAudit(repository, req, body.accountId, "gmail.scheduled_send.create", {
      operationId: body.operationId,
      scheduledEmailId: scheduled.id,
      providerDraftId: scheduled.providerDraftId,
      scheduledFor: scheduled.scheduledFor
    });
    return res.json({ ok: true, result: { ...publicScheduledEmail(scheduled), replayed: false } });
  }));

  app.post("/actions/gmail-scheduled-send-list", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const body = scheduledEmailListSchema.parse(req.body);
    const context = await authorizeAgent(repository, req, body.accountId, "gmail.schedule");
    if (!context.ok) return sendError(res, context.status, context.code, context.message);
    const session = req.agentSession!;
    const emails = await repository.listScheduledEmails(body.accountId, session.agentId, session.serverId);
    await succeededAudit(repository, req, body.accountId, "gmail.scheduled_send.list", { resultCount: emails.length });
    res.json({ ok: true, result: emails.map(publicScheduledEmail) });
  }));

  app.post("/actions/gmail-scheduled-send-cancel", requireAgentSession(repository), asyncRoute(async (req, res) => {
    const body = scheduledEmailCancelSchema.parse(req.body);
    const context = await authorizeAgent(repository, req, body.accountId, "gmail.schedule");
    if (!context.ok) return sendError(res, context.status, context.code, context.message);
    const session = req.agentSession!;
    const canceled = await repository.cancelScheduledEmail(
      body.scheduledEmailId,
      body.accountId,
      session.agentId,
      session.serverId
    );
    if (!canceled) {
      return sendError(
        res,
        409,
        "SCHEDULED_EMAIL_NOT_CANCELABLE",
        "The scheduled email was not found or is no longer waiting to send."
      );
    }
    await succeededAudit(repository, req, body.accountId, "gmail.scheduled_send.cancel", {
      scheduledEmailId: canceled.id
    });
    res.json({ ok: true, result: publicScheduledEmail(canceled) });
  }));

  if (dependencies.clientDistPath) {
    app.use(express.static(dependencies.clientDistPath, { index: false }));
  }

  app.get("/", (req, res) => {
    if (dependencies.clientDistPath) {
      return res.sendFile("index.html", { root: dependencies.clientDistPath });
    }
    const principal = req.session?.principal as RaftPrincipal | undefined;
    res.type("html").send(`<!doctype html><html><head><meta charset="utf-8"><title>Raft Gmail</title></head><body><h1>Raft Gmail</h1><p>Self-hosted Gmail read, draft, and scheduled-send capabilities for explicitly authorized Raft Agents.</p><p>${principal ? `Signed in as ${escapeHtml(principal.name)}. <a href="/auth/google/start">Connect Gmail</a>` : '<a href="/auth/raft/login">Login with Raft</a>'}</p><p><a href="/.well-known/raft-app-manifest.json">App manifest</a></p></body></html>`);
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      return sendError(res, 400, "INVALID_REQUEST", "Request validation failed.", error.issues);
    }
    const code = error instanceof Error ? (error.message.split(":")[0] ?? "INTERNAL_ERROR") : "INTERNAL_ERROR";
    const safeCodes = new Set([
      "RAFT_TOKEN_EXCHANGE_FAILED",
      "RAFT_TOKEN_EXCHANGE_MISSING_ACCESS_TOKEN",
      "RAFT_USERINFO_FAILED",
      "RAFT_USERINFO_INVALID_PRINCIPAL",
      "GOOGLE_REFRESH_TOKEN_MISSING",
      "GOOGLE_EMAIL_MISSING",
      "GOOGLE_EMAIL_NOT_VERIFIED"
    ]);
    return sendError(res, 500, safeCodes.has(code) ? code : "INTERNAL_ERROR", "The request could not be completed.");
  });

  return app;
}

function requireHuman(req: Request, res: Response, next: NextFunction) {
  const principal = req.session?.principal as RaftPrincipal | undefined;
  if (principal?.type === "human") return next();
  return sendError(res, 401, "HUMAN_SESSION_REQUIRED", "A Raft human session is required.");
}

function requireCsrf(req: Request, res: Response, next: NextFunction) {
  const expected = req.session?.csrfToken;
  const supplied = req.header("x-csrf-token");
  if (typeof expected === "string" && expected.length >= 16 && supplied === expected) return next();
  return sendError(res, 403, "CSRF_TOKEN_INVALID", "A valid session CSRF token is required.");
}

function requireAgentSession(repository: Repository) {
  return asyncRoute(async (req, res, next) => {
    const token = agentSessionToken(req);
    if (!token) return sendError(res, 401, "AGENT_SESSION_REQUIRED", "A service-local Agent session is required.");
    const session = await repository.getAgentSession(hashOpaqueToken(token));
    if (!session) return sendError(res, 401, "AGENT_SESSION_INVALID", "The Agent session is invalid or expired.");
    req.agentSession = session;
    next();
  });
}

async function authorizeAgent(repository: Repository, req: Request, accountId: string, scope: GrantScope) {
  const session = req.agentSession!;
  const account = await repository.getGmailAccount(accountId);
  if (!account || account.serverId !== session.serverId) {
    await repository.appendAudit({
      actorType: "agent",
      actorId: session.agentId,
      serverId: session.serverId,
      action: scope,
      outcome: "denied"
    });
    return { ok: false as const, status: 404, code: "ACCOUNT_NOT_FOUND", message: "Gmail account not found." };
  }
  const grant = await repository.getGrant(accountId, session.agentId, session.serverId);
  if (!grant?.enabled || !grant.scopes.includes(scope)) {
    await repository.appendAudit({
      actorType: "agent",
      actorId: session.agentId,
      serverId: session.serverId,
      accountId,
      action: scope,
      outcome: "denied"
    });
    return { ok: false as const, status: 403, code: "CAPABILITY_DENIED", message: "This Agent lacks the required account capability." };
  }
  return { ok: true as const, account };
}

async function performDraftOperation(input: {
  repository: Repository;
  gmail: GmailGateway;
  tokenVault: TokenVault;
  req: Request;
  res: Response;
  account: GmailAccount;
  action: "gmail.draft.create" | "gmail.draft.update";
  operationId: string;
  request: {
    accountId: string;
    operationId: string;
    draftId?: string | undefined;
    to: string[];
    cc?: string[] | undefined;
    subject: string;
    bodyText: string;
    bodyHtml?: string | undefined;
    threadId?: string | undefined;
  };
  invoke: (refreshToken: string, input: DraftInput) => Promise<{ id: string; messageId?: string }>;
}) {
  const session = input.req.agentSession!;
  const requestHash = crypto.createHash("sha256").update(JSON.stringify(input.request)).digest("hex");
  const begun = await input.repository.beginDraftOperation({
    accountId: input.account.id,
    agentId: session.agentId,
    operationId: input.operationId,
    action: input.action,
    requestHash,
    status: "pending",
    updatedAt: new Date().toISOString()
  });
  if (!begun.created) {
    if (begun.operation.action !== input.action || begun.operation.requestHash !== requestHash) {
      return sendError(input.res, 409, "OPERATION_ID_REUSED", "The operation ID was already used for a different request.");
    }
    if (begun.operation.status === "succeeded" && begun.operation.providerDraftId) {
      return input.res.json({ ok: true, result: { id: begun.operation.providerDraftId, replayed: true } });
    }
    return sendError(
      input.res,
      409,
      "OPERATION_OUTCOME_UNKNOWN",
      "A prior attempt may have reached Gmail. Reconcile the live draft before using a new operation ID."
    );
  }

  const draftInput: DraftInput = {
    to: input.request.to,
    ...(input.request.cc ? { cc: input.request.cc } : {}),
    subject: input.request.subject,
    bodyText: input.request.bodyText,
    ...(input.request.bodyHtml !== undefined ? { bodyHtml: input.request.bodyHtml } : {}),
    ...(input.request.threadId ? { threadId: input.request.threadId } : {})
  };
  try {
    const result = await input.invoke(input.tokenVault.decrypt(input.account.encryptedRefreshToken), draftInput);
    await input.repository.completeDraftOperation(input.account.id, session.agentId, input.operationId, result.id);
    await succeededAudit(input.repository, input.req, input.account.id, input.action, {
      operationId: input.operationId,
      providerDraftId: result.id
    });
    return input.res.json({ ok: true, result: { ...result, replayed: false } });
  } catch {
    await input.repository.appendAudit({
      actorType: "agent",
      actorId: session.agentId,
      serverId: session.serverId,
      accountId: input.account.id,
      action: input.action,
      outcome: "failed",
      operationId: input.operationId,
      metadata: { outcomeUnknown: true }
    });
    return sendError(
      input.res,
      502,
      "OPERATION_OUTCOME_UNKNOWN",
      "The Gmail write outcome is unknown. The service will not retry it automatically."
    );
  }
}

async function succeededAudit(
  repository: Repository,
  req: Request,
  accountId: string,
  action: string,
  metadata?: Record<string, unknown>
) {
  const session = req.agentSession!;
  await repository.appendAudit({
    actorType: "agent",
    actorId: session.agentId,
    serverId: session.serverId,
    accountId,
    action,
    outcome: "succeeded",
    ...(metadata?.operationId && typeof metadata.operationId === "string" ? { operationId: metadata.operationId } : {}),
    ...(metadata ? { metadata } : {})
  });
}

function publicAccount(account: GmailAccount) {
  return { id: account.id, email: account.email, serverId: account.serverId, createdAt: account.createdAt };
}

function publicScheduledEmail(email: ScheduledEmail) {
  return {
    id: email.id,
    accountId: email.accountId,
    operationId: email.operationId,
    scheduledFor: email.scheduledFor,
    status: email.status,
    ...(email.providerDraftId ? { providerDraftId: email.providerDraftId } : {}),
    ...(email.providerMessageId ? { providerMessageId: email.providerMessageId } : {}),
    ...(email.failureCode ? { failureCode: email.failureCode } : {}),
    createdAt: email.createdAt,
    updatedAt: email.updatedAt,
    ...(email.sentAt ? { sentAt: email.sentAt } : {}),
    ...(email.canceledAt ? { canceledAt: email.canceledAt } : {})
  };
}

function scheduledEmailReplayResponse(res: Response, email: ScheduledEmail, requestHash: string) {
  if (email.requestHash !== requestHash) {
    return sendError(res, 409, "OPERATION_ID_REUSED", "The operation ID was already used for a different request.");
  }
  if (email.status === "preparing" || email.status === "outcome_unknown") {
    return sendError(
      res,
      409,
      "OPERATION_OUTCOME_UNKNOWN",
      "A prior attempt may have created the Gmail draft. Reconcile it before using a new operation ID."
    );
  }
  return res.json({ ok: true, result: { ...publicScheduledEmail(email), replayed: true } });
}

function humanPrincipal(req: Request): RaftPrincipal & { type: "human" } {
  return req.session!.principal as RaftPrincipal & { type: "human" };
}

function isOwnedAccount(account: GmailAccount | null, principal: RaftPrincipal) {
  return Boolean(account && account.ownerId === principal.id && account.serverId === principal.serverId);
}

function bearerToken(req: Request): string {
  const value = req.header("authorization") ?? "";
  return value.startsWith("Bearer ") ? value.slice("Bearer ".length) : "";
}

function agentSessionCookieToken(req: Request): string {
  const value = req.session?.agentSessionToken;
  return typeof value === "string" ? value : "";
}

function agentSessionToken(req: Request): string {
  return bearerToken(req) || agentSessionCookieToken(req);
}

function requiredQuery(req: Request, name: string): string {
  const value = req.query[name];
  if (typeof value !== "string" || !value) throw new Error(`INVALID_${name.toUpperCase()}`);
  return value;
}

function noHeaderBreaks(value: string) {
  return !/[\r\n]/.test(value);
}

function sendError(res: Response, status: number, code: string, message: string, details?: unknown) {
  return res.status(status).json({ ok: false, error: { code, message, ...(details ? { details } : {}) } });
}

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    void handler(req, res, next).catch(next);
  };
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

interface OwnerRefPayload {
  ownerId: string;
  serverId: string;
  expiresAt: string;
}

function signOwnerRef(payload: OwnerRefPayload, secret: string) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

function verifyOwnerRef(value: string, secret: string, now: Date): OwnerRefPayload | null {
  const [encoded, signature, extra] = value.split(".");
  if (!encoded || !signature || extra) return null;
  const expected = crypto.createHmac("sha256", secret).update(encoded).digest();
  let supplied: Buffer;
  try {
    supplied = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<OwnerRefPayload>;
    if (typeof payload.ownerId !== "string" || typeof payload.serverId !== "string" ||
        typeof payload.expiresAt !== "string" || new Date(payload.expiresAt).getTime() <= now.getTime()) return null;
    return payload as OwnerRefPayload;
  } catch {
    return null;
  }
}
