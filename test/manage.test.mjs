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

function fixture(config = {}, account) {
  let writes = 0;
  const mgmt = createGatewayManagement({ getConfig: () => config,
    getAccount: id => id === 'a' ? account : undefined,
    async persist({ derive }) { const next = derive(config); config = next; writes++; },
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
