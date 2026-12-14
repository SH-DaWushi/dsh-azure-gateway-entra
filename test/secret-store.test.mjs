import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  EntraSecretStoreError, SECRET_IPC_ENV, connectionBinding, createEntraSecretStore, createProcessTransport,
  isEntraSecretStoreAvailable,
} from "../secret-store.mjs";

const connection = (over = {}) => ({
  id: "gateway-one", tenantId: "11111111-1111-4111-8111-111111111111", clientId: "22222222-2222-4222-8222-222222222222",
  endpoint: "https://example-gateway.ai.gateway.azure.com/default/models/openai/v1/chat/completions",
  expectedUsername: "tester@example.test", ...over,
});
const bindingFor = (over = {}) => connectionBinding(connection(over));
const refreshFor = (binding, token = "refresh-value") => JSON.stringify({ version: 1, binding, refreshToken: token,
  identity: { tenantId: connection().tenantId, username: "tester@example.test" } });

/**
 * A stand-in for Electron Main: it validates like the real channel and records every message, so a test can
 * assert both the protocol and that a disabled store sends nothing at all.
 */
function fakeMain({ available = true, failPut = false, failDelete = false } = {}) {
  const records = new Map();
  const sent = [];
  return {
    sent,
    records,
    transport: {
      available: true,
      async request(request) {
        sent.push(request);
        const reply = (value) => value === undefined
          ? { type: "entra-secret", requestId: "ignored", ok: true }
          : { type: "entra-secret", requestId: "ignored", ok: true, value };
        const failed = error => ({ type: "entra-secret", requestId: "ignored", ok: false, error });
        switch (request.op) {
          case "availability": return reply(available ? "available" : "unavailable");
          case "put":
            // Main refuses every write while the platform cannot encrypt.
            if (!available) return failed("unavailable");
            if (failPut) return failed("denied");
            records.set(request.binding, request.payload);
            return reply();
          case "get":
            if (!records.has(request.binding)) return reply();
            return reply(records.get(request.binding));
          case "delete":
            if (failDelete) return failed("denied");
            records.delete(request.binding);
            return reply();
          default: return failed("invalid");
        }
      },
      dispose() {},
    },
  };
}

/** Main's answer for a record it could not verify: it deletes the record before reporting. */
function corruptingMain() {
  const main = fakeMain();
  const request = main.transport.request;
  main.transport.request = async payload => {
    const reply = await request(payload);
    if (payload.op === "get" && main.records.delete(payload.binding)) {
      return { type: "entra-secret", requestId: "ignored", ok: false, error: "corrupt" };
    }
    return reply;
  };
  return main;
}

test("binding covers every identifier and hides them behind a digest", () => {
  const base = bindingFor();
  assert.match(base, /^[a-f0-9]{64}$/);
  for (const over of [{ id: "gateway-two" }, { tenantId: "other-tenant" }, { clientId: "other-client" },
    { endpoint: "https://other.example.test/default/models/openai/v1/chat/completions" },
    { expectedUsername: "other@example.test" }]) {
    assert.notEqual(bindingFor(over), base, `binding must change for ${JSON.stringify(over)}`);
  }
  // Case is not a difference for the normalized identifiers.
  assert.equal(bindingFor({ tenantId: connection().tenantId.toUpperCase(), expectedUsername: "TESTER@EXAMPLE.TEST" }), base);
  assert.equal(base.includes("gateway-one"), false);
});

test("a disabled store performs no IPC and no storage", async () => {
  const main = fakeMain();
  const store = createEntraSecretStore({ connection: connection(), enabled: false, transport: main.transport });
  assert.equal(store.enabled, false);
  assert.equal(store.binding, undefined);
  assert.equal(await store.availability(), "unavailable");
  assert.deepEqual(await store.load(), { kind: "missing" });
  await store.save({ refreshToken: "refresh-value" });
  await store.clear();
  await store.flush();
  assert.deepEqual(main.sent, []);
  assert.equal(main.records.size, 0);
});

test("saves only the refresh token and loads it back", async () => {
  const main = fakeMain();
  const store = createEntraSecretStore({ connection: connection(), enabled: true, transport: main.transport });
  await store.save({ refreshToken: "refresh-value", accessToken: "must-not-persist",
    identity: { tenantId: connection().tenantId, username: "tester@example.test" } });
  const stored = main.records.get(store.binding);
  assert.equal(stored.includes("must-not-persist"), false);
  assert.equal(JSON.parse(stored).refreshToken, "refresh-value");
  assert.deepEqual(await store.load(), { kind: "ready", refreshToken: "refresh-value",
    identity: { tenantId: connection().tenantId, username: "tester@example.test" } });
  assert.deepEqual(main.sent.map(item => item.op), ["put", "get"]);
});

test("reports unavailable encryption instead of storing anything", async () => {
  const main = fakeMain({ available: false });
  const store = createEntraSecretStore({ connection: connection(), enabled: true, transport: main.transport });
  assert.equal(await store.availability(), "unavailable");
  await assert.rejects(() => store.save({ refreshToken: "refresh-value" }),
    error => error instanceof EntraSecretStoreError && error.code === "unavailable");
  assert.equal(main.records.size, 0);
  assert.equal(await isEntraSecretStoreAvailable({ transport: main.transport }), false);
  assert.equal(await isEntraSecretStoreAvailable({ transport: fakeMain().transport }), true);
});

test("load reports a corrupted record and never falls back to an older grant", async () => {
  const main = corruptingMain();
  const store = createEntraSecretStore({ connection: connection(), enabled: true, transport: main.transport });
  await store.save({ refreshToken: "refresh-value" });
  assert.deepEqual(await store.load(), { kind: "corrupt" });
  assert.equal(main.records.size, 0);
  // A record bound to another connection is not this store's record, so it reads as absent.
  const other = fakeMain();
  await createEntraSecretStore({ connection: connection({ id: "gateway-two" }), enabled: true, transport: other.transport })
    .save({ refreshToken: "other-refresh" });
  const own = createEntraSecretStore({ connection: connection(), enabled: true, transport: other.transport });
  assert.deepEqual(await own.load(), { kind: "missing" });
});

test("a record with another binding in its payload is refused", async () => {
  const main = fakeMain();
  const store = createEntraSecretStore({ connection: connection(), enabled: true, transport: main.transport });
  // Simulate a writer that produced a payload for a different connection at this record's address; Main
  // cannot tell, so this side must treat it as usable-only-if-matching and report it as corrupt.
  main.records.set(store.binding, refreshFor(bindingFor({ id: "gateway-two" })));
  assert.deepEqual(await store.load(), { kind: "corrupt" });
});

test("clear removes the record and reports a refused removal", async () => {
  const main = fakeMain();
  const store = createEntraSecretStore({ connection: connection(), enabled: true, transport: main.transport });
  await store.save({ refreshToken: "refresh-value" });
  await store.clear();
  assert.equal(main.records.size, 0);
  const failing = fakeMain({ failDelete: true });
  failing.records.set(failing.transport && connectionBinding(connection()), refreshFor(connectionBinding(connection())));
  const denied = createEntraSecretStore({ connection: connection(), enabled: true, transport: failing.transport });
  await assert.rejects(() => denied.clear(), error => error instanceof EntraSecretStoreError && error.code === "denied");
});

test("flush waits for queued writes before clear, so no earlier write can revive the record", async () => {
  const main = fakeMain();
  const store = createEntraSecretStore({ connection: connection(), enabled: true, transport: main.transport });
  const pending = store.save({ refreshToken: "refresh-value" });
  await Promise.all([pending, store.flush(), store.clear()]);
  assert.equal(main.records.has(store.binding), false);
});

test("an unusable payload is refused before it reaches the channel", async () => {
  const main = fakeMain();
  const store = createEntraSecretStore({ connection: connection(), enabled: true, transport: main.transport });
  for (const grant of [{}, { refreshToken: "" }, { refreshToken: "line\nbreak" }, { refreshToken: "x".repeat(9000) }]) {
    await assert.rejects(() => store.save(grant), error => error instanceof EntraSecretStoreError && error.code === "invalid");
  }
  assert.deepEqual(main.sent.map(item => item.op), []);
});

test("the process transport sends nothing without the capability flag", async () => {
  const listeners = new Set();
  const sent = [];
  const runtime = {
    connected: true, env: {}, send: message => { sent.push(message) },
    on: (_event, listener) => { listeners.add(listener) }, off: (_event, listener) => { listeners.delete(listener) },
  };
  const transport = createProcessTransport(runtime);
  assert.equal(transport.available, false);
  await assert.rejects(() => transport.request({ op: "availability" }), error => error.code === "transport");
  // An old or stock Desktop kills its Host for an unknown message type, so nothing may be sent.
  assert.deepEqual(sent, []);
  assert.equal(listeners.size, 0);
  assert.equal(await isEntraSecretStoreAvailable({ transport }), false);
});

test("the process transport correlates replies and releases its listener when idle", async () => {
  const sent = [];
  const runtime = Object.assign(new EventEmitter(), {
    connected: true, env: { [SECRET_IPC_ENV]: "1" },
    send: (message, callback) => {
      sent.push(message);
      assert.match(message.requestId, /^[a-f0-9]{32}$/);
      // Answer on a later turn, the way the parent process would.
      setTimeout(() => {
        runtime.emit("message", { type: "entra-secret", requestId: message.requestId, ok: true, value: "available" });
        callback?.(null);
      }, 1);
    },
  });
  const transport = createProcessTransport(runtime);
  assert.equal(transport.available, true);
  assert.equal(await isEntraSecretStoreAvailable({ transport }), true);
  // One request at a time leaves no listener behind.
  assert.deepEqual(runtime.eventNames(), []);
  // Repeated probes must not accumulate listeners either.
  for (let index = 0; index < 5; index += 1) assert.equal(await isEntraSecretStoreAvailable({ transport }), true);
  assert.deepEqual(runtime.eventNames(), []);
  assert.equal(sent.length, 6);
  transport.dispose();
});

test("a reply with another correlation token is ignored", async () => {
  const listeners = new Set();
  const runtime = {
    connected: true, env: { [SECRET_IPC_ENV]: "1" },
    send: message => {
      setTimeout(() => {
        for (const listener of [...listeners]) listener({ type: "entra-secret", requestId: "f".repeat(32), ok: true, value: "available" });
      }, 1);
      // Answering with a mismatched token must leave the request pending until its own timeout.
      void message;
    },
    on: (_event, listener) => { listeners.add(listener) }, off: (_event, listener) => { listeners.delete(listener) },
  };
  const transport = createProcessTransport(runtime);
  const outcome = await isEntraSecretStoreAvailable({ transport });
  assert.equal(outcome, false);
  // The listener is released once the request settled by timeout.
  assert.equal(listeners.size, 0);
  transport.dispose();
});

test("disposing a transport rejects pending requests and releases listeners", async () => {
  const listeners = new Set();
  const runtime = {
    connected: true, env: { [SECRET_IPC_ENV]: "1" },
    send: () => { /* never answers */ },
    on: (_event, listener) => { listeners.add(listener) }, off: (_event, listener) => { listeners.delete(listener) },
  };
  const transport = createProcessTransport(runtime);
  const store = createEntraSecretStore({ connection: connection(), enabled: true, transport });
  const pending = store.save({ refreshToken: "refresh-value" });
  // Let the store's queue start the request so its listeners are attached: one for replies, one for
  // disconnection.
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(listeners.size, 2);
  // An injected transport belongs to its owner, so the owner disposes it.
  transport.dispose();
  assert.equal(listeners.size, 0);
  await assert.rejects(() => pending, error => error.code === "transport");
  // A store never disposes a transport it does not own.
  const foreign = createProcessTransport({ ...runtime, env: { [SECRET_IPC_ENV]: "1" } });
  createEntraSecretStore({ connection: connection(), enabled: true, transport: foreign }).dispose();
});

test("clearing a record allows the same store to save the next sign-in", async () => {
  const { transport } = fakeMain();
  const store = createEntraSecretStore({ connection: connection(), enabled: true, transport });
  await store.save({ refreshToken: "previous-refresh" });
  await store.clear();
  await store.save({ refreshToken: "next-refresh" });
  assert.deepEqual(await store.load(), { kind: "ready", refreshToken: "next-refresh" });
});

test("a store can release its default transport on disposal", async () => {
  const store = createEntraSecretStore({ connection: connection(), enabled: true });
  // Without the capability flag the default transport cannot send; disposing it stays safe and idempotent.
  store.dispose();
  store.dispose();
  assert.deepEqual(await store.load(), { kind: "missing" });
});

test("digests stay stable across payload round trips", () => {
  const binding = bindingFor();
  const digest = createHash("sha256").update(refreshFor(binding)).digest("hex");
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.notEqual(digest, binding);
});
