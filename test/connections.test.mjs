import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CONNECTIONS_VERSION, CONNECTION_LIMITS, LEGACY_PROVIDER,
  exportConnections, importConnections, mergeConnections, modelEndpoint, normalizeConnection, normalizeConnections,
} from '../connections.mjs';

const tenantId = '11111111-1111-4111-8111-111111111111';
const clientId = '22222222-2222-4222-8222-222222222222';
const base = 'https://example-gateway.ai.gateway.azure.com/test-route/models/openai/v1';
const model = { id: 'fixture/model', name: 'Fixture model' };
const named = (id, overrides = {}) => ({ id, name: `Fixture ${id}`, tenantId, clientId, endpoint: base, models: [model], ...overrides });
const portable = (...connections) => ({ version: CONNECTIONS_VERSION, connections });

test('base and both operation URLs normalize to the same base; model protocol determines the actual URL', () => {
  for (const suffix of ['', '/', '/chat/completions', '/responses', '/responses/']) {
    const connections = normalizeConnections({ connections: [named('fixture', {
      endpoint: base + suffix,
      models: [model, { id: 'response-model', name: 'Fixture Responses', apiStyle: 'responses' }],
    })] });
    const c = connections[0];
    assert.equal(c.endpoint, base);
    assert.equal(c.provider, 'azure-gateway-entra-fixture');
    assert.equal(c.enabled, true);
    assert.equal(c.redirectHost, 'localhost');
    assert.equal(c.redirectPort, 0);
    assert.equal(c.redirectPath, '/');
    assert.equal(c.models[0].alias, model.id);
    assert.equal(modelEndpoint(c, c.models[0]), `${base}/chat/completions`);
    assert.equal(modelEndpoint(c, c.models[1]), `${base}/responses`);
    assert.throws(() => modelEndpoint(c, { apiStyle: 'arbitrary' }), /model\.apiStyle/);
  }
  assert.equal(normalizeConnection(named('fixture', {
    endpoint: base.replace('https://example-gateway.ai.gateway.azure.com', 'HTTPS://EXAMPLE-GATEWAY.AI.GATEWAY.AZURE.COM'),
  })).endpoint, base);
});

test('named connections isolate DSH IDs even when model IDs and gateway aliases repeat', () => {
  const models = [{ ...model, alias: 'shared-alias' }];
  const [first, second] = normalizeConnections({ connections: [named('office', { models }), named('lab', { models })] });
  assert.notEqual(first.provider, second.provider);
  assert.equal(first.models[0].id, second.models[0].id);
  assert.equal(first.models[0].alias, second.models[0].alias);
  assert.throws(() => normalizeConnection(named('office', { models: [...models, { ...model, alias: 'other' }] })), /models\[1\]\.id.*conflicts/);
  assert.throws(() => normalizeConnections({ connections: [named('office'), named('office')] }), /connections\[1\]\.id.*conflicts/);
});

test('legacy configuration keeps provider/model IDs, account guard and singleton reasoning effort', () => {
  const config = {
    tenantId, endpoint: `${base}/chat/completions`, expectedUsername: 'local-guard@example.invalid',
    models: [{ ...model, reasoningEffort: 'medium', stopSupport: true, temperatureSupport: true }],
  };
  const [legacy] = normalizeConnections(config);
  assert.deepEqual({ id: legacy.id, provider: legacy.provider, clientId: legacy.clientId }, { id: 'legacy', provider: LEGACY_PROVIDER, clientId: '' });
  assert.equal(legacy.expectedUsername, config.expectedUsername);
  assert.equal(legacy.rememberLogin, false);
  assert.deepEqual(legacy.models[0], {
    ...model, alias: model.id, apiStyle: 'chat-completions', reasoningEffort: 'medium', reasoningEfforts: ['medium'],
    defaultReasoningEffort: 'medium', stopSupport: true, temperatureSupport: true, contextWindow: 0, maxOutputTokens: 0,
  });
  const copy = normalizeConnections(importConnections(exportConnections(config)))[0];
  const { expectedUsername: _account, ...portableLegacy } = legacy;
  assert.deepEqual(copy, portableLegacy);
  assert.deepEqual(normalizeConnections({ ...config, connections: [] }), []);
  assert.equal(normalizeConnections({ ...config, connections: [named('new')] })[0].provider, 'azure-gateway-entra-new');
  const merged = mergeConnections(config, portable(named('new')));
  assert.deepEqual(normalizeConnections(merged), [legacy, normalizeConnection(named('new'))]);
});

test('empty configuration and disabled or enabled connections without models support stepwise setup', () => {
  assert.deepEqual(normalizeConnections({}), []);
  assert.deepEqual(importConnections(exportConnections({ connections: [] })), { connections: [] });
  assert.deepEqual(normalizeConnection(named('staged', { enabled: false, models: [] })).models, []);
  assert.deepEqual(normalizeConnection(named('staged', { models: [] })).models, []);
  assert.throws(() => normalizeConnection(named('staged', { enabled: false, endpoint: 'https://invalid.example.invalid' })), /endpoint/);
});

test('portable migration retains topology/verified capabilities and excludes the local account guard', () => {
  const firstDevice = { connections: [named('chat', {
    expectedUsername: 'account-guard@example.invalid', redirectHost: '127.0.0.1', redirectPort: 12345,
    redirectPath: '/fixture/callback', enabled: false,
    models: [{ ...model, alias: 'chat-alias', toolSupport: 'supported', temperatureSupport: true, stopSupport: true,
      reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high', contextWindow: 65536, maxOutputTokens: 4096 }],
  }), named('responses', {
    endpoint: base + '/responses', models: [{ ...model, apiStyle: 'responses', reasoningEfforts: ['none', 'xhigh'] }],
  })] };
  const json = exportConnections(firstDevice);
  const saved = JSON.parse(json);
  assert.equal(saved.version, 1);
  assert.equal(saved.connections[0].clientId, clientId);
  assert.equal(saved.connections[0].tenantId, tenantId);
  assert.doesNotMatch(json, /expectedUsername|account-guard|provider|accessToken|secret/);
  const secondDevice = importConnections(json);
  assert.equal(exportConnections(secondDevice), json);
  const [chat, responses] = normalizeConnections(secondDevice);
  assert.equal(chat.provider, 'azure-gateway-entra-chat');
  assert.equal(chat.enabled, false);
  assert.equal(chat.redirectHost, '127.0.0.1');
  assert.equal(chat.redirectPort, 12345);
  assert.equal(chat.redirectPath, '/fixture/callback');
  assert.equal(chat.expectedUsername, undefined);
  assert.deepEqual(chat.models[0], {
    ...model, alias: 'chat-alias', apiStyle: 'chat-completions', toolSupport: 'supported',
    reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high',
    temperatureSupport: true, stopSupport: true, contextWindow: 65536, maxOutputTokens: 4096,
  });
  assert.equal(responses.models[0].defaultReasoningEffort, undefined);
  assert.equal(responses.models[0].toolSupport, undefined);
  assert.equal(responses.models[0].temperatureSupport, false);
  assert.equal(responses.models[0].stopSupport, false);
  assert.deepEqual(responses.models[0].reasoningEfforts, ['none', 'xhigh']);
  assert.deepEqual(mergeConnections({}, json), secondDevice);
});

test('merge refuses collisions and late validation failure without mutating either input', () => {
  const existing = { connections: [named('first', { expectedUsername: 'first-device@example.invalid' })] };
  const before = structuredClone(existing);
  const conflict = portable(named('second'), named('first'));
  const bad = portable(named('second'), named('third', { clientId: 'fictional-client-secret' }));
  const badBefore = structuredClone(bad);
  assert.throws(() => mergeConnections(existing, conflict), /merged connections\[2\]\.id.*conflicts with merged connections\[0\]\.id/);
  assert.throws(() => mergeConnections(existing, bad), error => /connections\[1\]\.clientId/.test(error.message)
    && !error.message.includes('fictional-client-secret'));
  assert.deepEqual(existing, before);
  assert.deepEqual(bad, badBefore);
  const merged = mergeConnections(existing, portable(named('second')));
  assert.equal(merged.connections[0].expectedUsername, existing.connections[0].expectedUsername);
  merged.connections[0].models[0].id = 'independent';
  assert.deepEqual(existing, before);
});

test('remember sign-in defaults off, travels only in local config, and is preserved on merge', () => {
  const local = { connections: [named('remembered', { rememberLogin: true }), named('private')] };
  assert.deepEqual(normalizeConnections(local).map(item => item.rememberLogin), [true, false]);
  assert.throws(() => normalizeConnection(named('bad', { rememberLogin: 'true' })), /rememberLogin must be a boolean/);
  const exported = exportConnections(local);
  assert.doesNotMatch(exported, /rememberLogin/);
  assert.deepEqual(normalizeConnections(importConnections(exported)).map(item => item.rememberLogin), [false, false]);
  const merged = mergeConnections(local, portable(named('new')));
  assert.deepEqual(normalizeConnections(merged).map(item => item.rememberLogin), [true, false, false]);
  for (const value of [true, false, null]) {
    assert.throws(() => importConnections(portable(named('new', { rememberLogin: value }))), /non-portable field/);
  }
});

test('portable input refuses unknown fields and credentials at every level without echoing them', () => {
  const sentinel = 'synthetic-value-never-quoted-by-errors';
  for (const candidate of [
    { ...portable(named('one')), [sentinel]: 'top-level test data' },
    portable(named('one', { accessToken: sentinel })),
    portable(named('one', { refreshToken: sentinel })),
    portable(named('one', { clientSecret: sentinel })),
    portable(named('one', { expectedUsername: sentinel })),
    portable(named('one', { provider: sentinel })),
    portable(named('one', { models: [{ ...model, apiKey: sentinel }] })),
    JSON.parse(`{"version":1,"connections":[],"__proto__":${JSON.stringify(sentinel)}}`),
  ]) {
    for (const input of [candidate, JSON.stringify(candidate)]) {
      assert.throws(() => importConnections(input), error => /unknown or non-portable field/.test(error.message)
        && !error.message.includes(sentinel));
    }
  }
  assert.throws(() => exportConnections({ connections: [named('one', { accessToken: sentinel })] }), /unknown or non-portable field/);
  assert.throws(() => normalizeConnections({ connections: [], apiKey: sentinel }), /unknown or non-portable field/);
  assert.throws(() => importConnections(`{"version":1,"connections":${JSON.stringify(sentinel)}`), error => /not valid JSON/.test(error.message)
    && !error.message.includes(sentinel));
  assert.throws(() => importConnections('{"version":2,"connections":[]}'), /portable config\.version must be 1/);
  assert.throws(() => importConnections('{"version":1,"\\u0076ersion":1,"connections":[]}'), /duplicate object fields/);
});

test('strict object validation rejects accessors and sparse or embellished arrays without reading values', () => {
  const config = portable(named('one'));
  let getterCalled = false;
  Object.defineProperty(config.connections[0], 'name', { enumerable: true, get() { getterCalled = true; return 'fixture name'; } });
  assert.throws(() => importConnections(config), /ordinary data properties/);
  assert.equal(getterCalled, false);
  assert.throws(() => importConnections({ version: 1, connections: new Array(2) }), /dense array/);
  assert.throws(() => normalizeConnections({ connections: Object.assign([], { key: 'sensitive-synthetic-value' }) }), /extra fields/);
  const payload = JSON.stringify(portable(named('one'))).replace('"id":"fixture/model"', '"id":"first","id":"fixture/model"');
  assert.throws(() => importConnections(payload), /duplicate object fields/);
});

test('strict endpoint scope excludes credentials, bare delimiters and URLs normalized by WHATWG URL', () => {
  for (const endpoint of [
    `${base}?api-key=synthetic`, `${base}?`, `${base}#`, `${base}#synthetic`,
    base.replace('https://', 'https://user:synthetic@'), base.replace('https://', 'https://@'),
    base.replace('.com/', '.com:443/'), base.replace('https:', 'http:'), base.replace('.com/', '.com.invalid/'),
    base.replace('/test-route/', '/a/../test-route/'), base.replace('/test-route/', '/a/%2E%2E/test-route/'),
    `${base}/pass-through`, base.replace('/test-route/', '/test-route/\n'), base.replace('/test-route/', '\\test-route/'),
    'https://ai.gateway.azure.com/test-route/models/openai/v1',
  ]) {
    assert.throws(() => normalizeConnection(named('one', { endpoint })), error => /connection\.endpoint/.test(error.message)
      && !error.message.includes('synthetic'));
    assert.throws(() => importConnections(portable(named('one', { endpoint }))), /connections\[0\]\.endpoint/);
  }
});

test('rejects malformed fields and contradictory capability statements', () => {
  for (const [field, value] of Object.entries({
    id: 'Mixed Capitals', name: ' ', enabled: 1, tenantId: 'bad', clientId: '', models: {},
    expectedUsername: false, redirectHost: 'example.invalid', redirectPort: 65536, redirectPath: '/callback?key=fixture',
  })) {
    assert.throws(() => normalizeConnection(named('one', { [field]: value })), new RegExp(`connection\\.${field}`));
  }
  for (const [field, value] of Object.entries({
    id: '\t', name: '', alias: '', apiStyle: 'completions', toolSupport: true, reasoningEffort: 'unverified',
    reasoningEfforts: ['high', 'high'], defaultReasoningEffort: 'low', temperatureSupport: 'true', stopSupport: null,
    contextWindow: -1, maxOutputTokens: 2.5,
  })) {
    assert.throws(() => normalizeConnection(named('one', { models: [{ ...model, [field]: value }] })),
      new RegExp(`models\\[0\\]\\.${field}`));
  }
  for (const [overrides, expected] of [
    [{ apiStyle: 'responses', stopSupport: true }, /stopSupport.*Responses API/],
    [{ reasoningEffort: 'low', reasoningEfforts: ['high'] }, /reasoningEffort.*included in reasoningEfforts/],
    [{ reasoningEffort: 'low', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' }, /defaultReasoningEffort.*agree/],
  ]) {
    assert.throws(() => normalizeConnection(named('one', { models: [{ ...model, ...overrides }] })), expected);
  }
});

test('verified minimal is portable on both APIs; max is restricted to Responses', () => {
  const config = { connections: [named('reasoning', { models: [
    { ...model, reasoningEffort: 'minimal' },
    { ...model, id: 'responses-route', apiStyle: 'responses', reasoningEfforts: ['minimal', 'max'], defaultReasoningEffort: 'max' },
  ] })] };
  const [chat, responses] = importConnections(exportConnections(config)).connections[0].models;
  assert.deepEqual(chat.reasoningEfforts, ['minimal']);
  assert.equal(chat.defaultReasoningEffort, 'minimal');
  assert.deepEqual(responses.reasoningEfforts, ['minimal', 'max']);
  assert.equal(responses.defaultReasoningEffort, 'max');
  for (const overrides of [{ reasoningEffort: 'max' }, { reasoningEfforts: ['max'] }, { defaultReasoningEffort: 'max' }]) {
    assert.throws(() => normalizeConnection(named('chat', { models: [{ ...model, ...overrides }] })), /reasoningeffort.*must be one of/i);
  }
});

test('portable size and connection/model limits are enforced with no truncation', () => {
  const full = Array.from({ length: CONNECTION_LIMITS.connections }, (_, i) => named(`c-${i}`, { models: [] }));
  const fullConfig = { connections: full };
  assert.equal(importConnections(exportConnections(fullConfig)).connections.length, CONNECTION_LIMITS.connections);
  assert.throws(() => importConnections(portable(...full, named('overflow'))), /at most 32 entries/);
  assert.throws(() => mergeConnections(fullConfig, portable(named('overflow'))), /merged connections must contain at most 32 entries/);
  assert.throws(() => normalizeConnection(named('overfull', { models: Array(CONNECTION_LIMITS.modelsPerConnection + 1).fill(model) })), /at most 128 entries/);
  const text = 'é'.repeat(Math.floor(CONNECTION_LIMITS.jsonBytes / 2));
  const oversized = portable(named('big', { name: text }));
  assert.throws(() => importConnections(JSON.stringify(oversized)), /UTF-8 bytes/);
  assert.throws(() => importConnections(oversized), /UTF-8 bytes/);
  assert.throws(() => exportConnections({ connections: oversized.connections }), /UTF-8 bytes/);
  const overhead = JSON.stringify(portable(named('big', { name: '' }))).length;
  const compact = JSON.stringify(portable(named('big', { name: 'a'.repeat(CONNECTION_LIMITS.jsonBytes - overhead - 1) })));
  assert.ok(compact.length < CONNECTION_LIMITS.jsonBytes);
  assert.throws(() => importConnections(compact), /UTF-8 bytes/);
});
