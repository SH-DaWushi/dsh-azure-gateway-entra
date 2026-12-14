import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveModelCapability, validateConfig } from '../config.mjs'
import { ChatCompletionsStreamError, streamChatCompletions } from '../stream.mjs'

const endpoint = 'https://example-gateway.ai.gateway.azure.com/default/models/openai/v1/chat/completions'
const accessToken = 'offline-test-token'
const model = { id: 'synthetic/model-alias', name: 'Synthetic model' }
const config = { tenantId: '11111111-1111-4111-8111-111111111111', endpoint, models: [model] }
const options = {
  provider: 'azure-gateway-entra',
  model: model.id,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
}
const tool = { name: 'fixture_tool', description: 'Test tool', parameters: { type: 'object', properties: {} } }

function makeRequest(capabilities, overrides, respond) {
  const bodies = []
  const response = () => new Response(
    'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )
  return {
    bodies,
    request: { endpoint, accessToken, options: { ...options, ...overrides }, modelCapabilities: capabilities,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(init.body))
        return (respond ?? response)()
      },
    },
  }
}

async function drain(request) {
  for await (const _chunk of streamChatCompletions(request)) {}
}

function assertBlocked(capabilities, overrides, message) {
  const { bodies, request } = makeRequest(capabilities, overrides)
  assert.throws(() => streamChatCompletions(request), error => {
    assert.ok(error instanceof ChatCompletionsStreamError)
    assert.equal(error.code, 'INVALID_CONFIG')
    assert.match(error.message, message)
    return true
  })
  assert.equal(bodies.length, 0)
}

test('legacy model remains tool-support unknown and sends unchanged tool declarations', async () => {
  assert.equal(validateConfig(config), endpoint)
  const capabilities = resolveModelCapability(model)
  assert.equal(capabilities.toolSupport, undefined)
  const { bodies, request } = makeRequest(capabilities, { tools: [tool] })
  await drain(request)
  assert.deepEqual(bodies[0].tools, [{ type: 'function', function: tool }])
})

test('config rejects invalid capability values without echoing configuration', () => {
  for (const [field, invalid] of Object.entries({
    toolSupport: 'not-a-capability', reasoningEffort: 'not-an-effort',
    temperatureSupport: 'true', stopSupport: 1, apiStyle: 'responses',
  })) {
    assert.throws(() => validateConfig({ ...config, models: [{ ...model, [field]: invalid }] }), new RegExp(field))
  }
})

test('unsupported tools fail synchronously with zero fetch calls', () => {
  assertBlocked({ toolSupport: 'unsupported' }, { tools: [tool] }, /Chat Completions.*not a gateway failure.*Responses API/)
})

test('unsupported tools still permit text-only requests without opt-in wire controls', async () => {
  for (const overrides of [{}, { tools: [] }]) {
    const { bodies, request } = makeRequest({ toolSupport: 'unsupported' }, overrides)
    await drain(request)
    assert.equal(bodies.length, 1)
    for (const key of ['tools', 'temperature', 'stop', 'reasoning_effort']) assert.ok(!Object.hasOwn(bodies[0], key))
  }
})

test('explicit temperature, stop and reasoning controls are not silently dropped', () => {
  assertBlocked({}, { temperature: 0 }, /temperatureSupport/)
  assertBlocked({ stopSupport: false }, { stop: ['END'] }, /stopSupport/)
  assertBlocked({ reasoningEffort: 'low' }, { reasoningEffort: 'high' }, /requested reasoning effort/)
  assertBlocked({ apiStyle: 'responses' }, {}, /supports Chat Completions only/)
})

test('opted-in sampling controls and configured reasoning effort reach the wire', async () => {
  const capabilities = resolveModelCapability({ ...model, toolSupport: 'supported',
    temperatureSupport: true, stopSupport: true, reasoningEffort: 'low' })
  const { request, bodies } = makeRequest(capabilities, { tools: [tool], temperature: 0,
    stop: ['END'], reasoningEffort: 'low' })
  await drain(request)
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].temperature, 0)
  assert.deepEqual(bodies[0].stop, ['END'])
  assert.equal(bodies[0].reasoning_effort, 'low')
  assert.deepEqual(bodies[0].tools, [{ type: 'function', function: tool }])
})

test('HTTP diagnostics keep allowlisted identifiers and never copy arbitrary error strings', async () => {
  const { request } = makeRequest({}, {}, () => new Response(JSON.stringify({ error: {
    type: 'invalid_request_error', code: 'unsupported_parameter', param: 'tools',
    message: `sensitive-provider-text ${accessToken}`,
  } }), { status: 400, headers: { 'x-request-id': 'request-123' } }))
  await assert.rejects(() => drain(request), error => {
    assert.equal(error.failure.code, 'INVALID_REQUEST')
    assert.equal(error.failure.status, 400)
    assert.equal(error.failure.requestId, 'request-123')
    assert.match(error.failure.message, /stage=http-response, origin=unknown/)
    assert.match(error.failure.message, /provider\.type=invalid_request_error, provider\.code=unsupported_parameter, provider\.param=tools/)
    assert.doesNotMatch(JSON.stringify(error.failure), /sensitive-provider-text|offline-test-token/)
    return true
  })
})

test('error properties and headers are not general-purpose diagnostic text channels', async () => {
  const { request } = makeRequest({}, {}, () => new Response(JSON.stringify({ error: {
    type: 'sensitive-identifier', code: accessToken, param: 'tools.0.function.parameters', message: 'private message',
  } }), { status: 400, headers: { 'x-request-id': accessToken } }))
  await assert.rejects(() => drain(request), error => {
    assert.equal(error.failure.requestId, undefined)
    assert.doesNotMatch(JSON.stringify(error.failure), /provider\.|sensitive-identifier|offline-test-token|private message/)
    return true
  })
})
