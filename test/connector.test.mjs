import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../connector.mjs";

const url = "https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize?state=example";
const tick = () => new Promise(resolve => setImmediate(resolve));

function mount({ host = "127.0.0.1", configured = true, signIn } = {}) {
  const state = { signedIn: false, configured, username: "private@example.test" };
  let registration;
  let removed = 0;
  const ctx = {
    webServer: { host },
    connectorAccounts: { register(value) { registration = value; return () => removed++; } },
  };
  const dispose = registerConnector(ctx, {
    key: "entra", packageName: "entra", snapshot: () => state,
    signIn: options => signIn(options, state), signOut: () => { state.signedIn = false; },
  });
  const { source, present } = registration;
  return { source, display: () => present(source.snapshot()), state, dispose, removed: () => removed };
}

test("launches, publishes only the authorization URL and status, and signs out", async () => {
  let finish;
  const app = mount({ signIn: async ({ notify }, state) => {
    notify(url);
    await new Promise(resolve => { finish = resolve; });
    state.signedIn = true;
  } });
  assert.equal(app.display().phase, "disconnected");
  const id = app.source.start("sign-in");
  assert.throws(() => app.source.start("sign-in"), /already running/);
  assert.throws(() => app.source.start("sign-out"), /already running/);
  await tick();
  assert.deepEqual(app.source.snapshot().operation, { id, kind: "sign-in", phase: "authorizing", cancellable: true, authorizationUrl: url });
  assert.deepEqual(app.display().buttons.map(item => item.command.kind), ["open", "cancel"]);
  assert.doesNotMatch(JSON.stringify(app.source.snapshot()), /private@example/);
  finish();
  await tick();
  assert.equal(app.display().phase, "connected");
  assert.equal(app.source.snapshot().result.outcome, "succeeded");
  app.source.start("sign-out");
  await tick();
  assert.equal(app.display().phase, "disconnected");
  assert.equal(app.source.snapshot().result.outcome, "succeeded");
  app.dispose();
});

test("cancellation removes the URL, blocks new operations until settlement, and ignores stale IDs", async () => {
  let request, finish;
  const app = mount({ signIn: options => {
    request = options;
    request.notify(url);
    return new Promise(resolve => { finish = resolve; });
  } });
  const id = app.source.start("sign-in");
  await tick();
  await app.source.cancel("other");
  assert.equal(request.signal.aborted, false);
  const cancelled = app.source.cancel(id);
  assert.equal(request.signal.aborted, true);
  request.notify(url);
  assert.equal(app.source.snapshot().operation.authorizationUrl, undefined);
  assert.throws(() => app.source.start("sign-in"), /already running/);
  finish();
  await cancelled;
  assert.equal(app.source.snapshot().result.outcome, "cancelled");
  app.dispose();
  app.dispose();
  assert.equal(app.removed(), 1);
});

test("refuses non-loopback and unconfigured starts and suppresses OAuth diagnostics", async () => {
  const remote = mount({ host: "10.0.0.2" });
  assert.deepEqual(remote.display().buttons, []);
  assert.throws(() => remote.source.start("sign-in"), /local DSH/);
  remote.dispose();
  const unconfigured = mount({ configured: false });
  assert.throws(() => unconfigured.source.start("sign-in"), /not available/);
  unconfigured.dispose();
  const bad = mount({ host: "::1", signIn: async ({ notify }) => {
    notify("https://login.microsoftonline.com@attacker.invalid/phishing#diagnostic");
  } });
  bad.source.start("sign-in");
  await tick();
  assert.equal(bad.source.snapshot().result.outcome, "failed");
  assert.doesNotMatch(JSON.stringify(bad.display()), /attacker|diagnostic/);
  assert.equal(bad.display().buttons[0].command.operation, "sign-in");
  bad.dispose();
});

test("disposal aborts the pending operation and ignores late notifications", async () => {
  let request;
  const app = mount({ signIn: options => {
    request = options;
    return new Promise(resolve => request.signal.addEventListener("abort", resolve, { once: true }));
  } });
  app.source.start("sign-in");
  await tick();
  app.dispose();
  assert.equal(request.signal.aborted, true);
  request.notify(url);
  await tick();
  assert.equal(app.source.snapshot().result, undefined);
  assert.equal(app.removed(), 1);
});
