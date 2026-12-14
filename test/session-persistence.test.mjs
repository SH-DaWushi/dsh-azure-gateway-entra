import test from "node:test";
import assert from "node:assert/strict";
import { createSession } from "../session.mjs";

const tenantId = "11111111-1111-4111-8111-111111111111";
const username = "tester@example.test";
const payload = (over = {}) => ({ accessToken: "a.b.c", expiresAt: Date.now() + 3_600_000, refreshToken: "refresh-value",
  tokenType: "Bearer", scopes: ["https://ai.gateway.azure.com/Data.All"],
  identity: { tenantId, username, objectId: "object-one" }, ...over });

/**
 * A stand-in for `secret-store.mjs` that records every call, so a test can assert the exact storage traffic
 * of one scenario — in particular that a disabled or non-remembering session performs none.
 */
function fakeStore({ available = "available", loaded, failSave = false, failClear = false } = {}) {
  const calls = [];
  const state = { record: loaded, saved: [], cleared: 0 };
  return {
    calls,
    state,
    enabled: true,
    binding: "b".repeat(64),
    async availability() { calls.push("availability"); return available; },
    async load() {
      calls.push("load");
      return state.record === undefined ? { kind: "missing" } : { kind: "ready", ...state.record };
    },
    async save(grant) {
      calls.push("save");
      if (failSave) throw new Error("storage refused the write");
      state.saved.push(grant);
      state.record = grant;
    },
    async flush() { calls.push("flush"); },
    async clear() {
      calls.push("clear");
      if (failClear) throw new Error("storage refused the removal");
      if (state.record !== undefined) state.cleared += 1;
      state.record = undefined;
    },
  };
}

const clientFor = ({ signInResult, refresh } = {}) => ({
  async signIn() { return signInResult ?? payload(); },
  async refresh(grant) {
    if (refresh !== undefined) return refresh(grant);
    return payload({ accessToken: "r.e.f", expiresAt: Date.now() + 3_600_000,
      identity: { tenantId, username, objectId: "object-one" } });
  },
});

test("a session without a store keeps the memory-only behavior and touches nothing", async () => {
  const session = createSession({ client: clientFor(), tenantId, expectedUsername: username });
  assert.deepEqual(session.snapshot(), { configured: true, signedIn: false, username: undefined });
  await session.signIn({ notify() {} });
  assert.deepEqual(session.snapshot(), { configured: true, signedIn: true, username });
  await session.signOut();
  assert.equal(await session.token(), undefined);
});

test("a disabled store performs no IPC and stores nothing", async () => {
  const store = fakeStore();
  store.enabled = false;
  const session = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: store });
  await session.signIn({ notify() {} });
  await session.token();
  await session.signOut();
  assert.deepEqual(store.calls, []);
  assert.equal(store.state.saved.length, 0);
});

test("mounting reads the stored record locally without contacting the network", async () => {
  let refreshes = 0;
  const store = fakeStore({ loaded: { refreshToken: "stored-refresh", identity: { tenantId, username, objectId: "object-one" } } });
  const session = createSession({ client: clientFor({ refresh: () => { refreshes += 1; return payload(); } }),
    tenantId, expectedUsername: username, secretStore: store });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(store.calls, ["availability", "load"]);
  // The record is reported as remembered, but nothing is signed in until an explicit request verifies it.
  assert.equal(session.snapshot().remembered, true);
  assert.equal(session.snapshot().signedIn, false);
  assert.equal(refreshes, 0);
});

test("a stored record becomes a session only when a model request needs a token", async () => {
  const store = fakeStore({ loaded: { refreshToken: "stored-refresh", identity: { tenantId, username, objectId: "object-one" } } });
  const session = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: store });
  assert.equal(await session.token(), "r.e.f");
  assert.equal(session.snapshot().signedIn, true);
  assert.deepEqual(store.calls, ["availability", "load", "save"]);
  // The rotated refresh token replaced the record.
  assert.equal(store.state.record.refreshToken, "refresh-value");
});

test("sign-in stores the refresh token and never the access token", async () => {
  const store = fakeStore();
  const session = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: store });
  await session.signIn({ notify() {} });
  assert.equal(store.state.record.refreshToken, "refresh-value");
  assert.equal("accessToken" in store.state.record, false);
  assert.equal(session.snapshot().remembered, true);
});

test("sign-out removes the stored record and reports a failed removal", async () => {
  const store = fakeStore();
  const session = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: store });
  await session.signIn({ notify() {} });
  await session.signOut();
  assert.equal(store.state.cleared, 1);
  assert.equal(store.state.record, undefined);

  const failing = fakeStore();
  const blocked = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: failing });
  await blocked.signIn({ notify() {} });
  failing.clear = async () => { throw new Error("storage refused the removal"); };
  await assert.rejects(() => blocked.signOut(), /removal/);
  assert.equal(blocked.snapshot().signedIn, false);
});

test("dispose clears only memory, so a remembered sign-in survives a remount", async () => {
  const store = fakeStore({ loaded: { refreshToken: "stored-refresh", identity: { tenantId, username, objectId: "object-one" } } });
  const session = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: store });
  await session.token();
  session.dispose();
  assert.equal(session.snapshot().signedIn, false);
  assert.equal(store.state.cleared, 0);
  assert.deepEqual(store.calls.filter(call => call === "clear"), []);
});

test("a definitive reauth rejection removes the record; a transient failure keeps it", async () => {
  const definitive = fakeStore({ loaded: { refreshToken: "stored-refresh", identity: { tenantId, username, objectId: "object-one" } } });
  const rejected = createSession({ client: clientFor({ refresh: () => {
    const error = new Error("expired"); error.reauthRequired = true; throw error;
  } }), tenantId, expectedUsername: username, secretStore: definitive });
  assert.equal(await rejected.token(), undefined);
  assert.equal(definitive.state.cleared, 1);
  assert.equal(rejected.snapshot().remembered, false);
  assert.equal(rejected.snapshot().restoring, false);

  const transient = fakeStore({ loaded: { refreshToken: "stored-refresh", identity: { tenantId, username, objectId: "object-one" } } });
  const offline = createSession({ client: clientFor({ refresh: () => {
    const error = new Error("network unavailable"); throw error;
  } }), tenantId, expectedUsername: username, secretStore: transient });
  assert.equal(await offline.token(), undefined);
  // The record survives so a later request can retry it.
  assert.equal(transient.state.cleared, 0);
  assert.equal(transient.state.record.refreshToken, "stored-refresh");
});

test("a stored record naming another account or tenant is removed, never used", async () => {
  for (const identity of [{ tenantId: "other-tenant", username, objectId: "object-one" },
    { tenantId, username: "other@example.test", objectId: "object-one" }]) {
    const store = fakeStore({ loaded: { refreshToken: "stored-refresh", identity } });
    const session = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: store });
    assert.notEqual(await session.token(), "r.e.f");
    assert.equal(store.state.cleared, 1);
    assert.equal(session.snapshot().signedIn, false);
  }
});

test("a refresh that returns another account removes the stored record", async () => {
  const store = fakeStore({ loaded: { refreshToken: "stored-refresh", identity: { tenantId, username, objectId: "object-one" } } });
  const session = createSession({ client: clientFor({ refresh: () => payload({
    accessToken: "x.y.z", identity: { tenantId, username, objectId: "object-two" } }) }),
  tenantId, expectedUsername: username, secretStore: store });
  assert.equal(await session.token(), undefined);
  assert.equal(store.state.cleared, 1);
});

test("unavailable storage reports it and stores nothing, leaving sign-in working", async () => {
  const store = fakeStore({ available: "unavailable" });
  const session = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: store });
  await session.signIn({ notify() {} });
  assert.equal(session.snapshot().signedIn, true);
  assert.equal(session.snapshot().remembered, false);
  assert.equal(session.snapshot().rememberSupported, false);
  assert.equal(store.state.saved.length, 0);
  assert.equal(await session.token(), "a.b.c");
});

test("a failed write reports not stored without failing the sign-in", async () => {
  const store = fakeStore({ failSave: true });
  const session = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: store });
  await session.signIn({ notify() {} });
  assert.equal(session.snapshot().signedIn, true);
  assert.equal(session.snapshot().remembered, false);
});

test("a failed write after account replacement cannot revive a previous saved account", async () => {
  const store = fakeStore({ failSave: true, loaded: { refreshToken: "previous-refresh" } });
  const session = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: store });
  await session.signIn({ notify() {} });
  assert.equal(store.state.record, undefined);
  assert.equal(session.snapshot().signedIn, true);
  assert.equal(session.snapshot().remembered, false);
});

test("a new sign-in replaces the previous account's record instead of reviving it", async () => {
  const store = fakeStore({ loaded: { refreshToken: "old-refresh", identity: { tenantId, username, objectId: "object-one" } } });
  const session = createSession({ client: clientFor({ signInResult: payload({ refreshToken: "new-refresh" }) }),
    tenantId, expectedUsername: username, secretStore: store });
  await new Promise(resolve => setImmediate(resolve));
  await session.signIn({ notify() {} });
  assert.equal(store.state.record.refreshToken, "new-refresh");
});

test("a grant with no refresh token removes any previous record", async () => {
  const store = fakeStore({ loaded: { refreshToken: "old-refresh", identity: { tenantId, username, objectId: "object-one" } } });
  const session = createSession({ client: clientFor({ signInResult: payload({ refreshToken: undefined }) }),
    tenantId, expectedUsername: username, secretStore: store });
  await new Promise(resolve => setImmediate(resolve));
  await session.signIn({ notify() {} });
  assert.equal(store.state.record, undefined);
});

test("a sign-out during a pending restore cannot revive the account", async () => {
  let release;
  const store = fakeStore({ loaded: { refreshToken: "stored-refresh", identity: { tenantId, username, objectId: "object-one" } } });
  const session = createSession({ client: clientFor({ refresh: () => new Promise((resolve) => {
    release = () => resolve(payload({ accessToken: "late.token" }));
  }) }), tenantId, expectedUsername: username, secretStore: store });
  const pending = session.token();
  await new Promise(resolve => setImmediate(resolve));
  await session.signOut();
  release();
  assert.equal(await pending, undefined);
  assert.equal(session.snapshot().signedIn, false);
  assert.equal(store.state.record, undefined);
});

test("snapshot reports persistence state only for a remembering connection", async () => {
  const store = fakeStore();
  const session = createSession({ client: clientFor(), tenantId, expectedUsername: username, secretStore: store });
  assert.deepEqual(Object.keys(session.snapshot()).sort(), ["configured", "rememberSupported", "remembered", "restoring", "signedIn", "username"]);
  const plain = createSession({ client: clientFor(), tenantId, expectedUsername: username });
  assert.deepEqual(Object.keys(plain.snapshot()).sort(), ["configured", "signedIn", "username"]);
});
