export const grantScopes = ["gmail.read", "gmail.draft", "gmail.schedule"] as const;
export type GrantScope = (typeof grantScopes)[number];

export type PrincipalType = "human" | "agent";

export interface RaftPrincipal {
  type: PrincipalType;
  id: string;
  name: string;
  serverId: string;
}

export interface GmailAccount {
  id: string;
  ownerId: string;
  serverId: string;
  email: string;
  encryptedRefreshToken: string;
  createdAt: string;
}

export interface AgentGrant {
  accountId: string;
  agentId: string;
  agentName: string;
  serverId: string;
  scopes: GrantScope[];
  enabled: boolean;
  updatedAt: string;
}

export interface AuthorizedAgentAccount {
  accountId: string;
  email: string;
  ownerId: string;
  scopes: GrantScope[];
  status: "active";
  connectedAt: string;
  grantUpdatedAt: string;
}

export type AccessRequestStatus = "pending" | "approved" | "denied";

export interface AgentAccessRequest {
  id: string;
  ownerId: string;
  serverId: string;
  agentId: string;
  agentName: string;
  requestedScopes: GrantScope[];
  reason: string;
  status: AccessRequestStatus;
  createdAt: string;
  updatedAt: string;
  decidedAt?: string;
}

export interface AgentSession {
  tokenHash: string;
  agentId: string;
  agentName: string;
  serverId: string;
  expiresAt: string;
}

export interface AuditEvent {
  actorType: PrincipalType;
  actorId: string;
  serverId: string;
  accountId?: string;
  action: string;
  outcome: "allowed" | "denied" | "succeeded" | "failed";
  operationId?: string;
  metadata?: Record<string, unknown>;
}

export interface DraftOperation {
  accountId: string;
  agentId: string;
  operationId: string;
  action: "gmail.draft.create" | "gmail.draft.update";
  requestHash: string;
  status: "pending" | "succeeded";
  providerDraftId?: string;
  updatedAt: string;
}

export type ScheduledEmailStatus =
  | "preparing"
  | "scheduled"
  | "sending"
  | "sent"
  | "canceled"
  | "outcome_unknown";

export interface ScheduledEmail {
  id: string;
  accountId: string;
  agentId: string;
  serverId: string;
  operationId: string;
  requestHash: string;
  providerDraftId?: string;
  providerMessageId?: string;
  scheduledFor: string;
  status: ScheduledEmailStatus;
  failureCode?: string;
  createdAt: string;
  updatedAt: string;
  sentAt?: string;
  canceledAt?: string;
}

export interface Repository {
  upsertGmailAccount(input: Omit<GmailAccount, "id" | "createdAt">): Promise<GmailAccount>;
  listGmailAccounts(ownerId: string, serverId: string): Promise<GmailAccount[]>;
  getGmailAccount(accountId: string): Promise<GmailAccount | null>;
  deleteGmailAccount(accountId: string, ownerId: string, serverId: string): Promise<boolean>;
  putGrant(grant: Omit<AgentGrant, "updatedAt">, ownerId: string): Promise<AgentGrant>;
  updateGrant(input: {
    accountId: string;
    agentId: string;
    ownerId: string;
    serverId: string;
    scopes: GrantScope[];
    enabled: boolean;
  }): Promise<AgentGrant | null>;
  deleteGrant(accountId: string, agentId: string, ownerId: string, serverId: string): Promise<boolean>;
  getGrant(accountId: string, agentId: string, serverId: string): Promise<AgentGrant | null>;
  listGrants(accountId: string, ownerId: string, serverId: string): Promise<AgentGrant[]>;
  listAuthorizedAgentAccounts(agentId: string, serverId: string): Promise<AuthorizedAgentAccount[]>;
  createAccessRequest(
    request: Omit<AgentAccessRequest, "id" | "status" | "createdAt" | "updatedAt" | "decidedAt">
  ): Promise<AgentAccessRequest>;
  listAccessRequests(ownerId: string, serverId: string): Promise<AgentAccessRequest[]>;
  decideAccessRequest(input: {
    requestId: string;
    ownerId: string;
    serverId: string;
    decision: "approved" | "denied";
    accountIds?: string[];
    scopes?: GrantScope[];
  }): Promise<{ request: AgentAccessRequest; grants: AgentGrant[] }>;
  putAgentSession(session: AgentSession): Promise<void>;
  getAgentSession(tokenHash: string): Promise<AgentSession | null>;
  deleteAgentSession(tokenHash: string): Promise<void>;
  appendAudit(event: AuditEvent): Promise<void>;
  beginDraftOperation(operation: DraftOperation): Promise<{ created: boolean; operation: DraftOperation }>;
  completeDraftOperation(
    accountId: string,
    agentId: string,
    operationId: string,
    providerDraftId: string
  ): Promise<DraftOperation>;
  beginScheduledEmail(
    email: ScheduledEmail
  ): Promise<{ created: boolean; email: ScheduledEmail }>;
  completeScheduledEmailPreparation(
    id: string,
    accountId: string,
    agentId: string,
    providerDraftId: string
  ): Promise<ScheduledEmail>;
  getScheduledEmailByOperation(accountId: string, agentId: string, operationId: string): Promise<ScheduledEmail | null>;
  listScheduledEmails(accountId: string, agentId: string, serverId: string): Promise<ScheduledEmail[]>;
  cancelScheduledEmail(id: string, accountId: string, agentId: string, serverId: string): Promise<ScheduledEmail | null>;
  claimDueScheduledEmails(now: string, limit: number): Promise<ScheduledEmail[]>;
  completeScheduledEmailSent(id: string, providerMessageId: string): Promise<ScheduledEmail>;
  completeScheduledEmailCanceled(id: string, failureCode: string): Promise<ScheduledEmail>;
  completeScheduledEmailOutcomeUnknown(id: string, failureCode: string): Promise<ScheduledEmail>;
}

export interface GmailSearchResult {
  id: string;
  threadId: string;
}

export interface GmailMessageResult {
  id: string;
  threadId: string;
  labelIds: string[];
  payload: unknown;
}

export interface DraftInput {
  to: string[];
  cc?: string[];
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  threadId?: string;
}

export interface GmailGateway {
  readAttachment(refreshToken: string, messageId: string, attachmentId: string): Promise<{ data: string; size: number; encoding: "base64url" }>;
  search(refreshToken: string, query: string, maxResults: number): Promise<GmailSearchResult[]>;
  read(refreshToken: string, messageId: string): Promise<GmailMessageResult>;
  createDraft(refreshToken: string, input: DraftInput): Promise<{ id: string; messageId?: string }>;
  updateDraft(refreshToken: string, draftId: string, input: DraftInput): Promise<{ id: string; messageId?: string }>;
  sendDraft(refreshToken: string, draftId: string): Promise<{ id: string; threadId: string }>;
}
