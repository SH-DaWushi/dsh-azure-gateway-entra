import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGatewayManagement } from '../manage.mjs';

const tenantId = '11111111-1111-4111-8111-111111111111';
const clientId = '22222222-2222-4222-8222-222222222222';
const row = id => ({ id, name: id, tenantId, clientId,
  endpoint: 'https://example-gateway.ai.gateway.azure.com/default/models/openai/v1',
  models: [{ id: 'stable', name: 'Example', alias: 'example/model', apiStyle: 'responses',
    reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' }] });
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(config = {}, account, options = {}) {
  let writes = 0;
  const mgmt = createGatewayManagement({ getConfig: () => config,
    getAccount: id => id === 'a' ? account : undefined,
    async persist({ derive }) { const next = derive(config); config = next; writes++; },
    ...options,
  });
  return { ...mgmt, get writes() { return writes; } };
}

test('save and merge use commit-time revisions and preserve the model settings', async () => {
  const mgmt = fixture();
  const initial = (await mgmt.handle({ action: 'read' })).value;
  const saved = await mgmt.handle({ action: 'save', revision: initial.revision,
    connections: [{ ...row('a'), expectedUsername: 'operator@example.test' }] });
  assert.equal(saved.ok, true);
  const stale = await mgmt.handle({ action: 'save', revision: initial.revision, connections: [] });
  assert.equal(stale.error.code, 'conflict');
  const exportFile = (await mgmt.handle({ action: 'export' })).value;
  assert.doesNotMatch(exportFile, /operator@example\.test|expectedUsername/);
  const exported = JSON.parse(exportFile).connections[0].models[0];
  assert.equal(exported.apiStyle, 'responses');
  assert.deepEqual(exported.reasoningEfforts, ['low', 'high']);
  assert.equal(exported.defaultReasoningEffort, 'low');
  const conflicted = await mgmt.handle({ action: 'import', revision: saved.value.revision, document: exportFile });
  assert.equal(conflicted.ok, false);
  const newDevice = fixture();
  const blank = (await newDevice.handle({ action: 'read' })).value;
  const imported = await newDevice.handle({ action: 'import', revision: blank.revision, document: exportFile });
  assert.deepEqual(imported.value.connections[0].models[0], exported);
  assert.equal(imported.value.accounts.a.signedIn, false);
  assert.equal(mgmt.writes, 1);
  assert.equal(newDevice.writes, 1);
});

test('local opt-in uses its own action and revision; old draft saves and portable merges preserve it', async () => {
  const cleared = [];
  const mgmt = fixture({ connections: [row('a'), row('b')] }, undefined, {
    rememberLoginAvailable: async () => true,
    async clearRememberedLogin(connection) { cleared.push(connection.id); },
  });
  const initial = (await mgmt.handle({ action: 'read' })).value;
  assert.equal(initial.accounts.a.rememberLoginAvailable, true);
  assert.equal(initial.accounts.a.rememberLoginStatus, undefined);
  assert.equal(initial.connections[0].rememberLogin, undefined);
  const topology = await mgmt.handle({ action: 'save', revision: initial.revision, connections: [{ ...row('a'), rememberLogin: true }] });
  assert.equal(topology.error.code, 'remember-login-change-required');
  const enabled = await mgmt.handle({ action: 'remember-login', id: 'a', enabled: true, revision: initial.revision });
  assert.equal(enabled.ok, true);
  assert.notEqual(enabled.value.revision, initial.revision);
  assert.equal(enabled.value.connections[0].rememberLogin, true);
  assert.equal(enabled.value.accounts.a.rememberLoginStatus, 'checking');
  assert.equal((await mgmt.handle({ action: 'read' })).value.accounts.a.rememberLoginStatus, 'not-stored');
  assert.equal(enabled.value.connections[1].rememberLogin, undefined);
  assert.deepEqual(cleared, []);
  assert.equal((await mgmt.handle({ action: 'remember-login', id: 'a', enabled: false, revision: initial.revision })).error.code, 'conflict');
  const save = await mgmt.handle({ action: 'save', revision: enabled.value.revision, connections: [{ ...row('a'), name: 'Changed' }, row('b')] });
  assert.equal(save.value.connections[0].rememberLogin, true);
  const add = document => mgmt.handle({ action: 'import', revision: save.value.revision, document: JSON.stringify(document) });
  assert.equal((await add({ version: 1, connections: [{ ...row('c'), rememberLogin: true }] })).error.code, 'invalid-config');
  const imported = await add({ version: 1, connections: [row('c')] });
  assert.deepEqual(imported.value.connections.map(connection => connection.rememberLogin === true), [true, false, false]);
  assert.doesNotMatch((await mgmt.handle({ action: 'export' })).value, /rememberLogin/);
});

test('old Desktop and disabled routes cannot opt in; baseline sign-in is unaffected', async () => {
  let signIns = 0;
  const account = { snapshot: () => ({ configured: true, signedIn: false }), async signIn() { signIns++; } };
  const mgmt = fixture({ connections: [row('a'), { ...row('b'), enabled: false }] }, account, {
    async rememberLoginAvailable() { throw new Error('synthetic-do-not-expose'); },
    async clearRememberedLogin() { assert.fail('opt-out must not touch stored credentials'); },
  });
  const initial = (await mgmt.handle({ action: 'read' })).value;
  assert.equal(initial.accounts.a.rememberLoginAvailable, false);
  assert.equal(initial.accounts.b.rememberLoginAvailable, false);
  for (const id of ['a', 'b']) {
    const result = await mgmt.handle({ action: 'remember-login', id, enabled: true, revision: initial.revision });
    assert.equal(result.error.code, 'remember-login-unavailable');
    assert.doesNotMatch(JSON.stringify(result), /synthetic-do-not-expose/);
  }
  assert.equal((await mgmt.handle({ action: 'sign-in', id: 'a' })).ok, true);
  await tick();
  assert.equal(signIns, 1);
  assert.equal(mgmt.writes, 0);
});

test('removing, disabling, or changing a remembered binding requires confirmed cleanup first', async () => {
  let shouldFail = true;
  const calls = [];
  const mgmt = fixture({ connections: [{ ...row('a'), rememberLogin: true }, row('b')] }, undefined, {
    rememberLoginAvailable: () => false,
    async clearRememberedLogin(connection) {
      calls.push(connection.id);
      if (shouldFail) throw new Error('synthetic-detail');
    },
  });
  const initial = (await mgmt.handle({ action: 'read' })).value;
  assert.equal(initial.accounts.a.rememberLoginStatus, 'unavailable');
  for (const connections of [[row('b')], [{ ...row('a'), enabled: false }], [{ ...row('a'), expectedUsername: 'different@example.test' }]]) {
    assert.equal((await mgmt.handle({ action: 'save', revision: initial.revision, connections })).error.code, 'remember-login-change-required');
  }
  assert.deepEqual(calls, []);
  const disable = () => mgmt.handle({ action: 'remember-login', id: 'a', enabled: false, revision: initial.revision });
  const failure = await disable();
  assert.equal(failure.error.code, 'remember-login-clear-failed');
  assert.doesNotMatch(JSON.stringify(failure), /synthetic-detail/);
  assert.equal((await mgmt.handle({ action: 'read' })).value.connections[0].rememberLogin, true);
  assert.equal(mgmt.writes, 0);
  shouldFail = false;
  const disabled = await disable();
  assert.equal(disabled.ok, true);
  assert.equal(disabled.value.connections[0].rememberLogin, undefined);
  assert.equal(disabled.value.accounts.a.rememberLoginStatus, undefined);
  assert.deepEqual(calls, ['a', 'a']);
  assert.equal(mgmt.writes, 1);
});

test('closing waits for credential cleanup and blocks mutations during cleanup', async () => {
  let confirmClear;
  const account = { snapshot: () => ({ configured: true, signedIn: false, rememberLoginStatus: 'stored' }) };
  const mgmt = fixture({ connections: [{ ...row('a'), rememberLogin: true }] }, account, {
    rememberLoginAvailable: () => true,
    clearRememberedLogin() { return new Promise(resolve => { confirmClear = resolve; }); },
  });
  const initial = (await mgmt.handle({ action: 'read' })).value;
  assert.equal(initial.accounts.a.rememberLoginStatus, 'stored');
  const closing = mgmt.handle({ action: 'remember-login', id: 'a', enabled: false, revision: initial.revision });
  await tick();
  assert.equal(mgmt.writes, 0);
  assert.equal((await mgmt.handle({ action: 'sign-in', id: 'a' })).error.code, 'remember-login-busy');
  confirmClear();
  assert.equal((await closing).ok, true);
  assert.equal(mgmt.writes, 1);
});

test('validation never commits credentials or echoes injected data', async () => {
  const mgmt = fixture();
  const revision = (await mgmt.handle({ action: 'read' })).value.revision;
  const result = await mgmt.handle({ action: 'save', revision, connections: [{ ...row('a'), clientSecret: 'do-not-echo' }] });
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /do-not-echo/);
  assert.equal(mgmt.writes, 0);
});

test('only pending sign-in exposes its URL; cancellation and export remove it', async () => {
  let flow;
  const account = { snapshot: () => ({ configured: true, signedIn: false }),
    signOut() {}, async signIn({ signal, notify }) {
      flow = signal;
      notify(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize?response_type=code&code_challenge_method=S256`);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    } };
  const mgmt = fixture({ connections: [row('a'), row('b')] }, account);
  assert.equal((await mgmt.handle({ action: 'sign-in', id: 'a' })).ok, true);
  await tick();
  const pending = (await mgmt.handle({ action: 'read' })).value.accounts;
  assert.ok(pending.a.authorizationUrl);
  assert.equal(pending.b.authorizationUrl, undefined);
  assert.doesNotMatch((await mgmt.handle({ action: 'export' })).value, /login\.microsoftonline/);
  const cancelled = await mgmt.handle({ action: 'cancel', id: 'a' });
  assert.equal(cancelled.value.accounts.a.authorizationUrl, undefined);
  assert.equal(flow.aborted, true);
  mgmt.dispose();
});
