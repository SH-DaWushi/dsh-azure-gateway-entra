import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeGatewayAdapter } from '../adapter.mjs';
import { normalizeConnections } from '../connections.mjs';
import { createModelAuthDriver } from '../model-auth-driver.mjs';

/** Stand-in for the harness `LlmError`: the Host shows a managed refusal only for this type. */
class LlmError extends Error {
  constructor(message, code) { super(message); this.code = code; }
  static fromFailure(failure) { return new LlmError(failure.message, failure.code); }
}

function fixture() {
  const calls = [];
  const runtime = { streamBound(...values) { calls.push(values); return (async function* () {})(); } };
  const connections = [
    { id: 'primary', name: 'Primary', enabled: true, clientId: 'fixture', models: [
      { id: 'stable', alias: 'wire/model', apiStyle: 'chat-completions', toolSupport: 'unsupported' },
    ] },
    { id: 'disabled', name: 'Disabled', enabled: false, clientId: 'fixture', models: [] },
  ];
  return { calls, driver: createModelAuthDriver({ runtime, connections, LlmError, localHost: () => true, authorizePeer: peer => peer === 'desktop' }) };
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

test('the model declares its native image capability and the driver forwards the Host projection', () => {
  const { driver, calls } = fixture();
  const capable = { ...request.model, input: ['text', 'image'] };
  const text = { role: 'user', content: [{ type: 'text', text: 'hello' }] };
  driver.stream({ ...request, model: capable, options: { ...request.options, messages: [text] } });
  assert.deepEqual(calls[0][1].input, ['text', 'image']);
  const unresolved = { ...request, model: capable, options: { ...request.options, messages: [
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'fixture' } }] },
  ] } };
  assert.throws(() => driver.validate(unresolved), /Host did not resolve/);
  const imageMessages = [{ role: 'user', source: { kind: 'fixture' }, content: [{ type: 'image', mediaType: 'image/png', data: 'AQ==' }] }];
  driver.stream({ ...unresolved, imageMessages });
  assert.strictEqual(calls[1][2].messages, imageMessages);
  assert.throws(() => driver.validate({ ...unresolved, imageMessages, model: { ...capable, input: ['text'] } }), /does not declare image input/);
  assert.equal(calls.length, 2);
});

test('every refusal is typed, so the Host shows its reason instead of a generic diagnostic', () => {
  const { driver } = fixture();
  for (const bad of [
    { ...request, ref: 'disabled' },
    { ...request, api: 'anthropic-messages' },
    { ...request, model: { ...request.model, thinkingLevelMap: { low: null } } },
    { ...request, model: { ...request.model, id: 'other' } },
  ]) {
    assert.throws(() => driver.validate(bad), error => error instanceof LlmError && error.code === 'INVALID_CONFIG');
  }
});

for (const [api, apiStyle] of [['openai-completions', 'chat-completions'], ['openai-responses', 'responses']]) {
  test(`managed ${apiStyle} carries user and tool image bytes only as data URLs in the JSON body`, async () => {
    const connections = normalizeConnections({ connections: [{ id: 'primary', name: 'Fixture gateway',
      endpoint: 'https://example-gateway.ai.gateway.azure.com/test-route/models/openai/v1',
      tenantId: '11111111-1111-4111-8111-111111111111', clientId: '22222222-2222-4222-8222-222222222222',
      models: [{ id: 'stable', name: 'Fixture model', alias: 'wire/model', apiStyle }],
    }] });
    const token = 'fixture-bearer-token';
    const calls = [];
    const runtime = makeGatewayAdapter({
      connections, LlmError, LlmAdapter: class {}, authorize: async () => true,
      createEntraClient: () => ({}),
      createSession: () => ({ token: async () => token, snapshot: () => ({}), signOut() {} }),
      fetchImpl(url, init) {
        calls.push({ url, init });
        const response = apiStyle === 'responses'
          ? 'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","id":"msg_a","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ok"}]}]}}\n\n'
          : 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
        return new Response(response, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    try {
      const driver = createModelAuthDriver({ runtime, connections, LlmError, localHost: () => true, authorizePeer: () => true });
      const image = { type: 'image', mediaType: 'image/png', data: 'AQ==' };
      const text = value => ({ type: 'text', text: value });
      const imageMessages = [
        { role: 'user', content: [text('before'), image, text('after')] },
        { role: 'assistant', content: [
          { type: 'tool-call', id: 'call_a', name: 'capture', arguments: '{}' },
          { type: 'tool-call', id: 'call_b', name: 'describe', arguments: '{}' },
        ] },
        { role: 'tool', toolCallId: 'call_a', content: [text('tool text'), image] },
        { role: 'tool', toolCallId: 'call_b', content: [text('second tool')] },
      ];
      const original = imageMessages.map(message => ({ ...message, content: message.content.map(block => block.type === 'image'
        ? { type: 'image', attachment: { attachmentId: 'fixture' } } : block) }));
      const managed = { ...request, api, reasoning: undefined, model: { ...request.model, input: ['text', 'image'] },
        options: { provider: 'native', model: 'stable', messages: original }, imageMessages };
      driver.validate(managed);
      const chunks = [];
      for await (const chunk of driver.stream(managed)) chunks.push(chunk);
      assert.equal(chunks.at(-1).reason.kind, 'stop');
      assert.equal(calls.length, 1);
      const { url, init } = calls[0];
      assert.ok(url.endsWith(apiStyle === 'responses' ? '/responses' : '/chat/completions'));
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token);
      assert.ok(!init.body.includes(token));
      assert.ok(!init.body.includes('attachmentId'));
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'wire/model');
      const dataUrl = 'data:image/png;base64,AQ==';
      if (apiStyle === 'responses') {
        const expectedImage = { type: 'input_image', detail: 'auto', image_url: dataUrl };
        const inputText = value => ({ type: 'input_text', text: value });
        assert.deepEqual(body.input[0], { type: 'message', role: 'user',
          content: [inputText('before'), expectedImage, inputText('after')] });
        assert.deepEqual(body.input[3], { type: 'function_call_output', call_id: 'call_a',
          output: [inputText('tool text'), expectedImage] });
        assert.deepEqual(body.input[4], { type: 'function_call_output', call_id: 'call_b', output: 'second tool' });
      } else {
        const expectedImage = { type: 'image_url', image_url: { url: dataUrl } };
        assert.deepEqual(body.messages[0], { role: 'user', content: [text('before'), expectedImage, text('after')] });
        assert.deepEqual(body.messages.slice(2), [
          { role: 'tool', tool_call_id: 'call_a', content: 'tool text' },
          { role: 'tool', tool_call_id: 'call_b', content: 'second tool' },
          { role: 'user', content: [text('Attached image(s) from tool result:'), expectedImage] },
        ]);
      }
    } finally {
      runtime.dispose();
    }
  });
}
