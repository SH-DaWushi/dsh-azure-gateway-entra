import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModelAuthDriver } from '../model-auth-driver.mjs';

function fixture() {
  const calls = [];
  const runtime = { streamBound(...values) { calls.push(values); return (async function* () {})(); } };
  const connections = [
    { id: 'primary', name: 'Primary', enabled: true, clientId: 'fixture', models: [
      { id: 'stable', alias: 'wire/model', apiStyle: 'chat-completions', toolSupport: 'unsupported' },
    ] },
    { id: 'disabled', name: 'Disabled', enabled: false, clientId: 'fixture', models: [] },
  ];
  return { calls, driver: createModelAuthDriver({ runtime, connections, localHost: () => true, authorizePeer: peer => peer === 'desktop' }) };
}

const request = { kind: 'azure-entra', ref: 'primary', api: 'openai-responses', reasoning: 'low',
  model: { id: 'stable', name: 'A', reasoning: true, thinkingLevelMap: { low: 'low', high: 'high' } },
  options: { model: 'stable', provider: 'native', reasoningEffort: 'low', maxTokens: 500, messages: [] } };

test('only the private peer reads the enabled target names, not connection configuration', async () => {
  const { driver } = fixture();
  assert.deepEqual(await driver.listTargets('browser'), []);
  assert.deepEqual(await driver.listTargets('desktop'), [{ id: 'primary', label: 'Primary' }]);
});

test('retains native IDs and caps, resolves the gateway separately and sends the configured wire reasoning value', () => {
  const { driver, calls } = fixture();
  driver.stream(request);
  assert.equal(calls[0][0], 'primary');
  assert.equal(calls[0][1].alias, 'wire/model');
  assert.equal(calls[0][1].apiStyle, 'responses');
  assert.equal(calls[0][1].toolSupport, undefined);
  assert.deepEqual(calls[0][1].reasoningEfforts, ['low']);
  assert.deepEqual(calls[0][2], request.options);
  driver.stream({ ...request, api: 'openai-completions', reasoning: 'high' });
  assert.equal(calls[1][1].toolSupport, 'unsupported');
  assert.equal(calls[1][2].reasoningEffort, 'high');
  driver.stream({ ...request, reasoning: 'off' });
  assert.equal(Object.hasOwn(calls[2][2], 'reasoningEffort'), false);
});

test('disabled targets and unsupported protocols abort before touching the transport', () => {
  const { driver, calls } = fixture();
  assert.throws(() => driver.stream({ ...request, ref: 'disabled' }), /enabled Azure gateway/);
  assert.throws(() => driver.stream({ ...request, api: 'anthropic-messages' }), /Chat Completions or Responses/);
  assert.throws(() => driver.stream({ ...request, model: { ...request.model, thinkingLevelMap: { low: null } } }), /reasoning level/);
  assert.equal(calls.length, 0);
});
