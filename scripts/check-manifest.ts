import assert from "node:assert/strict";
import { buildManifest } from "../src/manifest.js";

const manifest = buildManifest("https://example.test");
const actionNames = manifest.actions.map((action) => action.name);

assert.equal(manifest.schema, "raft-agent-manifest.v0");
assert.deepEqual(manifest.execution, { mode: "http_api", base_url: "https://example.test" });
assert.deepEqual(manifest.auth, {
  type: "login_with_raft",
  login_url: "https://example.test/auth/raft/login"
});
assert.deepEqual(actionNames, [
  "gmail-accounts-list",
  "gmail-access-request",
  "gmail-search",
  "gmail-attachment-read",
      "gmail-read",
  "gmail-draft-create",
  "gmail-draft-update",
  "gmail-scheduled-send-create",
  "gmail-scheduled-send-list",
  "gmail-scheduled-send-cancel"
]);
assert.equal(actionNames.includes("gmail-send"), false);
assert.equal(JSON.stringify(manifest).includes("gmail.send"), true);
assert.equal(JSON.stringify(manifest).includes("gmail.schedule"), true);
for (const action of manifest.actions) {
  assert.equal(action.endpoint.method, "POST");
  assert.match(action.endpoint.path, /^\/actions\/gmail-/);
  assert.equal("response" in action, false);
}
process.stdout.write("manifest capability boundary verified\n");
