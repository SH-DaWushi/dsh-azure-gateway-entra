import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { ChatCompletionsStreamError } from '../stream.mjs'
import { assertResponsesCapabilities, responsesUrl, streamResponses } from '../responses.mjs'

const TOKEN = 'offline-test-token-do-not-echo'
const HOST = 'gateway-fixture.eastus2-01.ai.gateway.azure.com'
const BASE = `https://${HOST}/tenant-route/models/openai/v1`
const EXPECTED_URL = `${BASE}/responses`
const text = value => ({ type: 'text', text: value })
const user = value => ({ role: 'user', content: [text(value)] })
const tool = { name: 'lookup', description: 'Look up by optional query.',
  parameters: { type: 'object', properties: { query: { type: 'string' } } } }
const opts = extra => ({ provider: 'azure-gateway-entra', model: 'fixture-alias', messages: [user('你好')], ...extra })
const frame = (type, event) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...event })}\r\n\r\n`
const itemAdded = (output_index, item) => frame('response.output_item.added', { output_index, item })
const itemDone = (output_index, item) => frame('response.output_item.done', { output_index, item })
const completed = (output, usage) => frame('response.completed', { response: { status: 'completed', output, usage } })
const response = (body, init = {}) => new Response(body, { headers: { 'content-type': 'text/event-stream' }, ...init })
const completeText = (text = 'OK') => completed([message('msg-final', text)])
const message = (id, ...parts) => ({ type: 'message', id, role: 'assistant', status: 'completed',
  content: parts.map(text => ({ type: 'output_text', text, annotations: [] })) })
const functionCall = (id, args, status = 'completed', callId = `call_${id}`) => ({
  type: 'function_call', id: `fc_${id}`, call_id: callId, name: 'lookup', arguments: args, status,
})

function request(overrides = {}) {
  return { endpoint: BASE, accessToken: TOKEN, options: opts(),
    fetchImpl: () => response(completeText()), ...overrides }
}

async function collect(iterator) {
  const chunks = []
  for await (const chunk of iterator) chunks.push(chunk)
  return chunks
}

function failWith(code, sensitive = []) {
  return error => {
    assert.ok(error instanceof ChatCompletionsStreamError)
    assert.equal(error.failure.code, code)
    assert.ok(Object.isFrozen(error.failure))
    assert.equal(error.cause, undefined)
    assert.equal(error.detail, undefined)
    for (const value of [TOKEN, ...sensitive]) assert.ok(!inspect(error).includes(value))
    return true
  }
}

test('dispatch builds a stateless Responses request and uses only the chosen origin', async () => {
  let called = 0
  const stream = streamResponses(request({ endpoint: `${BASE}/`,
    modelCapabilities: { apiStyle: 'responses', toolSupport: 'supported', temperatureSupport: true,
      reasoningEfforts: ['none', 'medium'], defaultReasoningEffort: 'medium' },
    options: opts({ system: 'Instructions', temperature: 0, reasoningEffort: 'none', maxTokens: 420,
      stop: [], previous_response_id: 'resp-forbidden', tools: [tool] }),
    attributionHeaders: { 'User-Agent': 'test-agent', Accept: 'text/plain', Authorization: 'other',
      'api-key': 'key-not-allowed', host: 'untrusted.example.test' },
    fetchImpl(url, init) {
      called += 1
      assert.equal(url, EXPECTED_URL)
      assert.equal(init.method, 'POST')
      assert.equal(init.redirect, 'error')
      const headers = new Headers(init.headers)
      assert.equal(headers.get('authorization'), `Bearer ${TOKEN}`)
      assert.equal(headers.get('accept'), 'text/event-stream')
      assert.equal(headers.get('content-type'), 'application/json')
      assert.equal(headers.get('user-agent'), 'test-agent')
      assert.equal(headers.get('host'), null)
      assert.equal(headers.get('api-key'), null)
      assert.deepEqual(JSON.parse(init.body), {
        model: 'fixture-alias', input: [{ type: 'message', role: 'system', content: 'Instructions' },
          { type: 'message', role: 'user', content: '你好' }], stream: true, store: false,
        include: ['reasoning.encrypted_content'], reasoning: { effort: 'none' }, max_output_tokens: 420,
        temperature: 0, tools: [{ type: 'function', strict: false, ...tool }],
      })
      return response(completeText())
    },
  }))
  assert.equal(called, 0)
  assert.equal((await collect(stream)).at(-1).reason.kind, 'stop')
  assert.equal(called, 1)
  assert.equal(responsesUrl(`${EXPECTED_URL}/`).href, EXPECTED_URL)
  assert.equal(responsesUrl(BASE.replace(HOST, HOST.toUpperCase())).href, EXPECTED_URL)
  for (const endpoint of [
    BASE.replace('https:', 'http:'), BASE.replace(HOST, 'gateway.example.test'), BASE.replace(HOST, `${HOST}.example.test`),
    BASE.replace(HOST, `${HOST}:443`), BASE.replace(HOST, `${HOST}:8443`), BASE.replace(HOST, `${TOKEN}@${HOST}`),
    `${BASE}/chat/completions`, `${EXPECTED_URL}?api-version=v1`, `${EXPECTED_URL}?`, `${EXPECTED_URL}#fragment`,
    `${EXPECTED_URL}#`, `${EXPECTED_URL}/../responses`, BASE.replace('/tenant-route', '/prefix/../tenant-route'),
    `${EXPECTED_URL}\n`, `${EXPECTED_URL}//`,
  ]) {
    assert.throws(() => streamResponses(request({ endpoint, fetchImpl: () => assert.fail('must not send to invalid URL') })),
      failWith('INVALID_CONFIG'))
  }
})

test('unsupported tools, unverified sampling, stop, and unlisted reasoning fail before dispatch', () => {
  const responses = { apiStyle: 'responses' }
  for (const [given, capability] of [
    [{ tools: [tool] }, { ...responses, toolSupport: 'unsupported' }],
    [{ temperature: 0.3 }],
    [{ stop: ['a'] }, { ...responses, stopSupport: true }],
    [{ reasoningEffort: 'medium' }, { ...responses, reasoningEfforts: ['low', 'high'] }],
    [{}, { ...responses, reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'medium' }],
    [{}, { apiStyle: 'chat-completions' }],
  ]) {
    assert.throws(() => assertResponsesCapabilities(opts(given), capability), failWith('INVALID_CONFIG'))
  }
  assert.throws(() => assertResponsesCapabilities(opts({ temperature: Infinity }), { ...responses, temperatureSupport: true }),
    failWith('INVALID_REQUEST'))
  assert.throws(() => streamResponses(request({ options: opts({ messages: [{ role: 'tool', content: [text('x')] }] }),
    fetchImpl: () => assert.fail('must not send a malformed tool result') })), failWith('INVALID_REQUEST'))
})

test('standalone reasoning uses configured default or legacy explicit value, and otherwise omits the control', async () => {
  for (const [modelCapabilities, expected, reasoningEffort] of [
    [{ reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' }, { effort: 'high' }],
    [{ reasoningEffort: 'low' }, { effort: 'low' }],
    [{ reasoningEfforts: ['low', 'high'] }, undefined],
    [{ reasoningEfforts: ['minimal', 'max'] }, { effort: 'minimal' }, 'minimal'],
    [{ reasoningEfforts: ['minimal', 'max'], defaultReasoningEffort: 'minimal' }, { effort: 'max' }, 'max'],
    [undefined, undefined],
  ]) {
    const chunks = await collect(streamResponses(request({ modelCapabilities, options: opts({ reasoningEffort }), fetchImpl(_url, { body }) {
      assert.deepEqual(JSON.parse(body).reasoning, expected)
      return response(completeText())
    } })))
    assert.equal(chunks.at(-1).reason.kind, 'stop')
  }
})

test('SSE handles fragmented UTF-8, comments, multiline data, named events and disjoint accounting', async () => {
  const bodyText = ': heart beat\r\n\r\n'
    + 'event: response.output_text.delta\r\ndata: {"output_index":0,\r\ndata: "content_index":0,"item_id":"msg-one","delta":"你好"}\r\n\r\n'
    + frame('response.output_text.done', { output_index: 0, content_index: 0, item_id: 'msg-one', text: '你好。' })
    + completed([message('msg-one', '你好。', 'Second content part')], { input_tokens: 18, output_tokens: 7, total_tokens: 25,
      input_tokens_details: { cached_tokens: 6 }, output_tokens_details: { reasoning_tokens: 3 } })
  const bytes = new TextEncoder().encode(bodyText)
  const body = new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 1) controller.enqueue(bytes.slice(i, i + 1))
    controller.close()
  } })
  const chunks = await collect(streamResponses(request({ fetchImpl: () => response(body) })))
  assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), ['你好', '。', 'Second content part'])
  assert.deepEqual(chunks.filter(c => c.type === 'block-end').map(c => c.block), [text('你好。'), text('Second content part')])
  assert.deepEqual(chunks.at(-2), { type: 'usage', usage: { inputTokens: 12, outputTokens: 7,
    cacheReadTokens: 6, reasoningTokens: 3, totalTokens: 25 } })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('parallel calls use call_id, replay exactly once per history item, and replay encrypted reasoning only on the exact route', async () => {
  const secretSummary = 'not-for-session-log-summary'
  const reason1 = { type: 'reasoning', id: 'rs_one', encrypted_content: 'opaque-1',
    summary: [{ type: 'summary_text', text: secretSummary }], content: [{ type: 'reasoning_text', text: 'raw-secret' }] }
  const reason2 = { type: 'reasoning', id: 'rs_two', encrypted_content: 'opaque-2', summary: [] }
  const c1 = functionCall('one', '{"query":"one"}')
  const c2 = functionCall('two', '{"query":"two"}')
  const body = itemDone(0, reason1)
    + itemAdded(1, { ...c1, arguments: '', status: 'in_progress' })
    + itemDone(2, reason2)
    + itemAdded(3, { ...c2, arguments: '', status: 'in_progress' })
    + frame('response.function_call_arguments.delta', { output_index: 3, item_id: 'fc_two', delta: '{"query":' })
    + frame('response.function_call_arguments.delta', { output_index: 1, item_id: 'fc_one', delta: '{"query":' })
    + frame('response.reasoning_text.delta', { output_index: 2, item_id: 'rs_two', delta: 'raw-secret' })
    + frame('response.function_call_arguments.done', { output_index: 1, item_id: 'fc_one', arguments: c1.arguments })
    + itemDone(1, c1)
    + frame('response.function_call_arguments.delta', { output_index: 3, item_id: 'fc_two', delta: '"two"}' })
    + itemDone(3, c2)
    + completed([reason1, c1, reason2, c2])
  const wireModel = 'gateway-wire-alias'
  const replayScope = 'offline-tenant-and-client'
  const chunks = await collect(streamResponses(request({ wireModel, replayScope, options: opts({ tools: [tool] }), fetchImpl: () => response(body) })))
  const blocks = chunks.filter(c => c.type === 'block-end').map(c => c.block)
  assert.deepEqual(blocks, [c1, c2].map(call => ({ type: 'tool-call', id: call.call_id, name: call.name, arguments: call.arguments })))
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  assert.doesNotMatch(JSON.stringify(chunks), /not-for-session-log-summary|raw-secret|offline-tenant-and-client/)
  const { replayState } = chunks.at(-1)
  const oldOptions = opts()
  const assistant = { role: 'assistant', content: [...blocks, { type: 'reasoning', text: 'old-raw-thinking' }],
    source: { kind: 'model', model: oldOptions.model, provider: oldOptions.provider,
      replayState: { ...replayState, blocks: [...replayState.blocks, 3] } } }
  const results = [
    { role: 'tool', source: { kind: 'tool', callId: c1.call_id }, content: [text('one result')] },
    { role: 'tool', toolCallId: c2.call_id, content: [text('two result')] },
  ]
  for (const [endpoint, route, alias, scope, includesReasoning] of [
    [EXPECTED_URL, {}, wireModel, replayScope, true],
    [EXPECTED_URL, { provider: 'other-provider' }, wireModel, replayScope, false],
    [EXPECTED_URL, { model: 'other-dsh-model' }, wireModel, replayScope, false],
    [EXPECTED_URL, {}, 'other-wire-alias', replayScope, false],
    [BASE.replace('tenant-route', 'changed-route'), {}, wireModel, replayScope, false],
    [EXPECTED_URL, {}, wireModel, 'changed-tenant-or-client', false],
    [EXPECTED_URL, {}, wireModel, undefined, false],
  ]) {
    await collect(streamResponses(request({ endpoint, wireModel: alias, replayScope: scope,
      options: opts({ ...route, messages: [user('run'), assistant, ...results] }),
      fetchImpl(_url, { body }) {
        const { input, model, store, previous_response_id } = JSON.parse(body)
        assert.equal(model, alias)
        assert.equal(store, false)
        assert.equal(previous_response_id, undefined)
        assert.deepEqual(input.slice(1), [
          ...(includesReasoning ? [{ type: 'reasoning', id: reason1.id, encrypted_content: 'opaque-1', summary: [] }] : []),
          { type: 'function_call', call_id: c1.call_id, name: c1.name, arguments: c1.arguments },
          ...(includesReasoning ? [{ type: 'reasoning', id: reason2.id, encrypted_content: 'opaque-2', summary: [] }] : []),
          { type: 'function_call', call_id: c2.call_id, name: c2.name, arguments: c2.arguments },
          { type: 'function_call_output', call_id: c1.call_id, output: 'one result' },
          { type: 'function_call_output', call_id: c2.call_id, output: 'two result' },
        ])
        assert.doesNotMatch(body, /raw-secret|old-raw-thinking|not-for-session-log-summary|offline-tenant-and-client/)
        return response(completeText())
      },
    })))
  }
  const unscoped = await collect(streamResponses(request({ wireModel, fetchImpl: () => response(body) })))
  assert.equal(unscoped.at(-1).replayState, undefined)
  assert.throws(() => streamResponses(request({ replayScope: '' })), failWith('INVALID_CONFIG'))
  await assert.rejects(collect(streamResponses(request({ options: opts({ messages: [user('run'), assistant, ...results] }),
    fetchImpl: () => response(completed([functionCall('new', '{}', 'completed', c1.call_id)])),
  }))), failWith('MALFORMED_RESPONSE'))
})

test('truncation, provider failure/cancellation, refusal, duplicate and malformed tool calls never report successful tools', async () => {
  const incomplete = (reason, output = []) => frame('response.incomplete', { response: { status: 'incomplete',
    incomplete_details: { reason }, output, usage: { input_tokens: 9, output_tokens: 2 } } })
  const chunks = await collect(streamResponses(request({ fetchImpl: () => response(incomplete('max_output_tokens', [
    message('msg-truncated', 'partial'), functionCall('truncated', '{', 'incomplete'),
  ])) })))
  assert.equal(chunks.at(-1).reason.kind, 'max-tokens')
  assert.equal(chunks.at(-1).replayState, undefined)
  assert.ok(!chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
  assert.deepEqual(chunks.at(-2).usage, { inputTokens: 9, outputTokens: 2, totalTokens: 11 })
  const sensitive = 'provider-error-private-echo'
  for (const [body, code] of [
    [incomplete('content_filter'), 'CONTENT_REFUSED'],
    [incomplete(sensitive), 'MALFORMED_RESPONSE'],
    [frame('response.failed', { response: { status: 'failed', error: { code: 'server_error', message: sensitive } } }), 'SERVER'],
    [frame('error', { error: { type: 'too_many_requests', code: 'no_capacity', message: sensitive } }), 'RATE_LIMIT'],
    [frame('response.failed', { response: { status: 'cancelled' } }), 'ABORTED'],
    [frame('response.cancelled', {}), 'ABORTED'],
    [completed([{ type: 'message', id: 'msg-refusal', content: [{ type: 'refusal', refusal: sensitive }] }]), 'CONTENT_REFUSED'],
    [completed([functionCall('a', '{}'), functionCall('b', '{}', 'completed', 'call_a')]), 'MALFORMED_RESPONSE'],
    [completed([functionCall('a', `{"unclosed":"${sensitive}`)]), 'INVALID_TOOL_ARGUMENTS'],
    [completed([functionCall('a', '{}', 'in_progress')]), 'MALFORMED_RESPONSE'],
    ['data: [DONE]\n\n', 'STREAM_CLOSED'],
    ['event: response.completed\ndata: invalid private response\n\n', 'MALFORMED_RESPONSE'],
  ]) {
    await assert.rejects(collect(streamResponses(request({ fetchImpl: () => response(body) }))), failWith(code, [sensitive, 'invalid private response']))
  }
})

test('HTTP failures preserve only safe facts, never error payloads or foreign origins', async () => {
  const privateError = 'tenant-private-message'
  await assert.rejects(collect(streamResponses(request({ fetchImpl: () => new Response(JSON.stringify({
    error: { code: 'rate_limit_exceeded', message: `${privateError} ${TOKEN}` },
  }), { status: 429, headers: { 'retry-after': '2', 'content-type': 'application/json', 'x-request-id': privateError } }) }))), error => {
    assert.ok(failWith('RATE_LIMIT', [privateError])(error))
    assert.equal(error.failure.status, 429)
    assert.equal(error.failure.providerRetryAfterMs, 2000)
    return true
  })
  await assert.rejects(collect(streamResponses(request({ fetchImpl: () => ({ status: 200,
    redirected: false, url: 'https://elsewhere.example.test/redirected' }) }))), failWith('TRANSPORT'))
  await assert.rejects(collect(streamResponses(request({ fetchImpl: () => Response.redirect('https://elsewhere.example.test') }))), failWith('HTTP_302'))
  await assert.rejects(collect(streamResponses(request({ fetchImpl: () => { throw new Error(`${TOKEN} ${privateError}`) } }))),
    failWith('TRANSPORT', [privateError]))
  const body = new ReadableStream({ start(controller) {
    controller.error(new ChatCompletionsStreamError(privateError, 'SERVER', { cause: new Error(TOKEN) }))
  } })
  await assert.rejects(collect(streamResponses(request({ fetchImpl: () => response(body) }))), failWith('TRANSPORT', [privateError]))
})

test('cancellation settles an uncooperative fetch/body and disconnects an early consumer', { timeout: 1500 }, async () => {
  const waiting = new AbortController()
  const noResponse = collect(streamResponses(request({ signal: waiting.signal, fetchImpl: () => new Promise(() => {}) })))
  waiting.abort(new Error(TOKEN))
  await assert.rejects(noResponse, failWith('ABORTED'))

  const reading = new AbortController()
  let began, closed = false
  const started = new Promise(resolve => { began = resolve })
  const body = new ReadableStream({ pull() { began(); return new Promise(() => {}) }, cancel() { closed = true } })
  const noData = collect(streamResponses(request({ options: opts({ signal: reading.signal }), fetchImpl: () => response(body) })))
  await started
  reading.abort(TOKEN)
  await assert.rejects(noData, failWith('ABORTED'))
  assert.equal(closed, true)

  let signal
  const streaming = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(frame('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'first' })))
  } })
  for await (const chunk of streamResponses(request({ fetchImpl: (_url, init) => { signal = init.signal; return response(streaming) } }))) {
    assert.equal(chunk.type, 'block-start')
    break
  }
  assert.equal(signal.aborted, true)
  assert.equal(streaming.locked, false)
})
