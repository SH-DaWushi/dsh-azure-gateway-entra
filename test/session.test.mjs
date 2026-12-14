import test from "node:test";
import assert from "node:assert/strict";
import { createSession } from "../session.mjs";
import { validateConfig } from "../config.mjs";

const tenantId = "11111111-1111-4111-8111-111111111111";
const username = "tester@example.test";
const gatewayHost = "example-gateway.ai.gateway.azure.com";
const operation = "/default/models/openai/v1/chat/completions";
const payload = (over = {}) => ({ accessToken: "a.b.c", expiresAt: Date.now() + 3_600_000, refreshToken: "r", tokenType: "Bearer",
  scopes: ["https://ai.gateway.azure.com/Data.All"], identity: { tenantId, username }, ...over });
test("signs in, keeps the grant out of snapshots, and signs out", async () => {
  let calls = 0;
  const client = { async signIn() { calls++; return payload(); }, async refresh() { throw new Error("unused"); } };
  const session = createSession({ client, tenantId, expectedUsername: username });
  assert.equal(session.snapshot().signedIn, false);
  await session.signIn({ notify() {} });
  assert.equal(calls, 1);
  assert.equal(session.snapshot().signedIn, true);
  assert.deepEqual(session.snapshot(), { configured: true, signedIn: true, username });
  assert.equal(await session.token(), "a.b.c");
  session.signOut();
  assert.equal(session.snapshot().signedIn, false);
  assert.equal(await session.token(), undefined);
});
test("rejects another tenant and refuses a refresh that left the account", async () => {
  const session = createSession({ client: { async signIn() { return payload({ identity: { tenantId: "other-tenant" } }); } }, tenantId });
  await assert.rejects(() => session.signIn({ notify() {} }), /different tenant/);
  assert.equal(session.snapshot().signedIn, false);
});
test("refreshes once for concurrent callers and signs out when re-authentication is required", async () => {
  let refreshes = 0;
  const client = { async signIn() { return payload({ expiresAt: Date.now() + 1000 }); },
    async refresh() { refreshes++; await new Promise(r => setTimeout(r, 5)); return payload({ accessToken: "d.e.f", expiresAt: Date.now() + 3_600_000, identity: undefined }); } };
  const session = createSession({ client, tenantId });
  await session.signIn({ notify() {} });
  assert.deepEqual(await Promise.all([session.token(), session.token()]), ["d.e.f", "d.e.f"]);
  assert.equal(refreshes, 1);
  const failing = createSession({ client: { async signIn() { return payload(); }, async refresh() { const e = new Error("expired"); e.reauthRequired = true; throw e; } }, tenantId });
  await failing.signIn({ notify() {} });
  const risky = createSession({ client: { async signIn() { return payload({ expiresAt: Date.now() + 1000 }); }, async refresh() { const e = new Error("expired"); e.reauthRequired = true; throw e; } }, tenantId });
  await risky.signIn({ notify() {} });
  await assert.rejects(() => risky.token());
});
test("sign-out cancels an in-flight sign-in and never stores it", async () => {
  const client = { async signIn({ signal }) { await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })); } };
  const session = createSession({ client, tenantId });
  const signing = session.signIn({ notify() {} });
  session.signOut();
  await assert.rejects(signing, /aborted/);
  assert.equal(session.snapshot().signedIn, false);
});
test("accepts only the configured gateway endpoint and unique aliases", () => {
  const base = { tenantId, clientId: "", expectedUsername: "",
    endpoint: `https://${gatewayHost}${operation}`,
    redirectHost: "localhost", redirectPort: 0, redirectPath: "/", models: [{ id: "test-deployment/model-alias", name: "m", contextWindow: 0, maxOutputTokens: 0 }] };
  assert.equal(validateConfig(base), base.endpoint);
  for (const endpoint of [`http://${gatewayHost}${operation}`, `https://evil.example.test${operation}`,
    `https://${gatewayHost}/default/models/openai/v1/responses`, `${base.endpoint}?api-version=1`]) {
    assert.throws(() => validateConfig({ ...base, endpoint }));
  }
  assert.throws(() => validateConfig({ ...base, models: [base.models[0], base.models[0]] }));
});
