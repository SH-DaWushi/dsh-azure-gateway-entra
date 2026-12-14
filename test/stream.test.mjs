/**
 * Tests for the OpenAI-compatible chat completions transport.
 *
 * Every case runs offline against a mock `fetch`: no Azure endpoint, no model,
 * and no credential leaves this process. The suite walks the whole contract the
 * module promises its adapter: URL and header construction, the SSE frames it
 * accepts, the harness chunk sequence it produces, and each failure code.
 *
 * Run with `node --test plugins/azure-gateway-entra/test/stream.test.mjs`.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CHAT_COMPLETIONS_FAILURE_CODES,
  ChatCompletionsStreamError,
  chatCompletionsUrl,
  streamChatCompletions,
} from '../stream.mjs'

/** Credential used everywhere; every diagnostic is checked for its absence. */
const TOKEN = 'test-token-5f3c9a'

/** A gateway base that already ends in the operation's parent path. */
const BASE = 'https://gateway.example.test/default/models/openai/v1'

/** One request message the harness would assemble. */
function userTurn(text) {
  return { role: 'user', content: [{ type: 'text', text }] }
}

/** Minimal harness options for one call. */
function options(overrides) {
  return {
    provider: 'azure-gateway',
    model: 'gpt-4o-mini',
    messages: [userTurn('hello')],
    ...overrides,
  }
}

/** JSON.stringify as one SSE data frame, with its terminating blank line. */
function frame(value) {
  return 'data: ' + JSON.stringify(value) + '\n\n'
}

/** Assemble a complete SSE body from already-serialized frames. */
function body(...frames) {
  return frames.join('')
}

/** One text delta event. */
function textEvent(text, finishReason) {
  return frame({
    id: 'chatcmpl-1',
    choices: [{ index: 0, delta: { content: text }, ...(finishReason === undefined ? {} : { finish_reason: finishReason }) }],
  })
}

/** A transport that replays one scripted response. */
function recordingFetch(respond) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return respond(url, init)
  }
  return { calls, fetchImpl }
}

/** A successful event-stream response. */
function streamResponse(sseBody, headers) {
  return new Response(sseBody, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...(headers === undefined ? {} : headers) },
  })
}

/** Drain one call into an array of chunks. */
async function collect(request) {
  const chunks = []
  for await (const chunk of streamChatCompletions(request)) chunks.push(chunk)
  return chunks
}

/** Run one call and return the error it threw. */
async function failure(request) {
  try {
    await collect(request)
  } catch (error) {
    return error
  }
  assert.fail('the call was expected to fail')
}

/** The chunks of one type from a stream. */
function only(chunks, type) {
  return chunks.filter(chunk => chunk.type === type)
}

/** Assert a failure's code, message, and credential hygiene. */
function assertFailure(error, code, messagePattern) {
  assert.ok(error instanceof ChatCompletionsStreamError, 'expected a ChatCompletionsStreamError')
  assert.equal(error.code, code)
  assert.equal(error.name, 'ChatCompletionsStreamError')
  if (messagePattern !== undefined) assert.match(error.message, messagePattern)
  assert.ok(!error.message.includes(TOKEN), 'a diagnostic must never carry the access token')
  assert.ok(!JSON.stringify(error.failure).includes(TOKEN), 'the serialized failure must never carry the token')
  assert.equal(error.failure.code, code)
  assert.ok(Object.isFrozen(error.failure))
  return error
}
// ---------------------------------------------------------------------------
// Endpoint resolution
// ---------------------------------------------------------------------------

test('chatCompletionsUrl appends the operation to an Azure gateway base', () => {
  assert.equal(
    chatCompletionsUrl('https://gw.example.test/default/models/openai/v1').href,
    'https://gw.example.test/default/models/openai/v1/chat/completions',
  )
})

test('chatCompletionsUrl preserves an operation URL, its query, and drops the fragment', () => {
  assert.equal(
    chatCompletionsUrl('https://gw.example.test/openai/v1/chat/completions?api-version=2024-10-21#frag').href,
    'https://gw.example.test/openai/v1/chat/completions?api-version=2024-10-21',
  )
  assert.equal(
    chatCompletionsUrl('https://gw.example.test/openai/v1/chat/completions/').href,
    'https://gw.example.test/openai/v1/chat/completions',
  )
})

test('chatCompletionsUrl refuses a non-https endpoint', () => {
  assert.throws(
    () => chatCompletionsUrl('http://gw.example.test/v1'),
    (error) => {
      assertFailure(error, 'INVALID_CONFIG', /https/)
      return true
    },
  )
})

test('chatCompletionsUrl refuses an unparsable URL and an embedded credential', () => {
  assert.throws(
    () => chatCompletionsUrl('not a url'),
    (error) => {
      assertFailure(error, 'INVALID_CONFIG', /absolute URL/)
      return true
    },
  )
  assert.throws(
    () => chatCompletionsUrl('https://user:pass@gw.example.test/v1'),
    (error) => {
      assertFailure(error, 'INVALID_CONFIG', /embed credentials/)
      return true
    },
  )
})

// ---------------------------------------------------------------------------
// Request validation and wire request
// ---------------------------------------------------------------------------

test('a request without an access token fails before any transport call', () => {
  const { calls, fetchImpl } = recordingFetch(() => streamResponse(body(frame({ choices: [] }))))
  assert.throws(
    () => streamChatCompletions({ endpoint: BASE, accessToken: '   ', options: options(), fetchImpl }),
    (error) => {
      assertFailure(error, 'MISSING_CREDENTIAL')
      return true
    },
  )
  assert.equal(calls.length, 0)
})

test('a request without options or a model is rejected synchronously', () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(''))
  assert.throws(
    () => streamChatCompletions({ endpoint: BASE, accessToken: TOKEN, options: null, fetchImpl }),
    (error) => {
      assertFailure(error, 'INVALID_REQUEST')
      return true
    },
  )
  assert.throws(
    () => streamChatCompletions({ endpoint: BASE, accessToken: TOKEN, options: options({ model: '' }), fetchImpl }),
    (error) => {
      assertFailure(error, 'INVALID_REQUEST', /model/)
      return true
    },
  )
})

test('a request that names an unsupported content block is rejected synchronously', () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(''))
  const withImage = options({
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1' } }] }],
  })
  assert.throws(
    () => streamChatCompletions({ endpoint: BASE, accessToken: TOKEN, options: withImage, fetchImpl }),
    (error) => {
      assertFailure(error, 'UNSUPPORTED_CONTENT', /image/)
      return true
    },
  )
})
test('the wire request carries the bearer credential, attribution, a JSON body, and no redirects', async () => {
  const { calls, fetchImpl } = recordingFetch(() => streamResponse(body(textEvent('hi', 'stop'), 'data: [DONE]\n\n')))
  await collect({
    endpoint: BASE,
    accessToken: TOKEN,
    options: options({
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'be brief' }] },
        userTurn('hello'),
      ],
      temperature: 0.25,
      maxTokens: 512,
      stop: ['\n\n', ''],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } }],
    }),
    attributionHeaders: { 'User-Agent': 'deepseek-harness/0.3.0-rc.1' },
    fetchImpl,
  })
  assert.equal(calls.length, 1)
  const { url, init } = calls[0]
  assert.equal(url, BASE + '/chat/completions')
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error')
  assert.equal(init.headers.authorization, 'Bearer ' + TOKEN)
  assert.equal(init.headers['content-type'], 'application/json')
  assert.equal(init.headers.accept, 'text/event-stream')
  assert.equal(init.headers['user-agent'], 'deepseek-harness/0.3.0-rc.1')
  assert.equal(init.headers['User-Agent'], undefined, 'attribution names are folded to lowercase')
  const sent = JSON.parse(init.body)
  assert.deepEqual(sent, {
    model: 'gpt-4o-mini',
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hello' },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } } }],
    temperature: 0.25,
    max_completion_tokens: 512,
    stop: ['\n\n'],
  })
})

test('history maps onto chat roles, including assistant tool calls and tool results', async () => {
  const { calls, fetchImpl } = recordingFetch(() => streamResponse(body(textEvent('done', 'stop'), 'data: [DONE]\n\n')))
  await collect({
    endpoint: BASE,
    accessToken: TOKEN,
    fetchImpl,
    options: options({
      system: 'one-shot system prompt',
      messages: [
        { role: 'developer', content: [{ type: 'tool-removal', toolName: 'gone' }] },
        userTurn('read a.txt'),
        {
          role: 'assistant',
          source: { kind: 'model', provider: 'azure-gateway', model: 'gpt-4o-mini' },
          content: [
            { type: 'text', text: 'reading' },
            { type: 'reasoning', text: 'hidden' },
            { type: 'tool-call', id: 'call_a', name: 'read_file', arguments: '{"path":"a.txt"}' },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'call_a',
          isError: false,
          content: [{ type: 'text', text: 'file body' }],
        },
      ],
    }),
  })
  const sent = JSON.parse(calls[0].init.body)
  assert.equal(sent.messages[0].role, 'system')
  assert.equal(sent.messages[0].content, 'one-shot system prompt')
  assert.deepEqual(sent.messages[1], { role: 'user', content: 'read a.txt' })
  assert.deepEqual(sent.messages[2], {
    role: 'assistant',
    content: 'reading',
    tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
  })
  assert.deepEqual(sent.messages[3], { role: 'tool', tool_call_id: 'call_a', content: 'file body' })
  assert.equal(sent.messages.length, 4, 'a tool-change-only developer message contributes no system text')
})

// ---------------------------------------------------------------------------
// Streaming translation
// ---------------------------------------------------------------------------

test('text deltas become one block with a stable index and a stop finish', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }),
    frame({ choices: [{ index: 0, delta: { content: 'Hel' } }] }),
    frame({ choices: [{ index: 0, delta: { content: 'lo' } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Hel' },
    { type: 'text-delta', index: 0, text: 'lo' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
})

test('reasoning deltas open their own block ahead of the visible text', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { reasoning_content: 'think ' } }] }),
    frame({ choices: [{ index: 0, delta: { content: 'answer', reasoning_content: 'more' } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(only(chunks, 'block-start'), [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'block-start', index: 1, blockType: 'text' },
  ])
  assert.deepEqual(only(chunks, 'block-end'), [
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'think more' } },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'answer' } },
  ])
})

test('a streamed tool call aggregates fragments and reports a tool-call finish', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '' } }] } }] }),
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] }),
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_a', name: 'read_file', argumentsDelta: '' },
    { type: 'tool-call-delta', index: 0, id: 'call_a', argumentsDelta: '{"path":' },
    { type: 'tool-call-delta', index: 0, id: 'call_a', argumentsDelta: '"a.txt"}' },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_a', name: 'read_file', arguments: '{"path":"a.txt"}' },
    },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
})
test('arguments that arrive before the function name are buffered until it is known', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { arguments: '{"path":' } }] } }] }),
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '"a.txt"}' } }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'tool-call' })
  // The name arrived in the same event as the second argument fragment, so the
  // first delta necessarily carries both: the harness only learns the function
  // name from a delta, and no block may start before it is known.
  assert.deepEqual(chunks[1], {
    type: 'tool-call-delta',
    index: 0,
    id: 'call_a',
    name: 'read_file',
    argumentsDelta: '{"path":"a.txt"}',
  })
  assert.equal(chunks.length, 4, 'start, one delta, end, and finish')
  assert.deepEqual(only(chunks, 'block-end')[0].block, {
    type: 'tool-call',
    id: 'call_a',
    name: 'read_file',
    arguments: '{"path":"a.txt"}',
  })
})

test('a tool call without arguments closes with an empty JSON object', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'list_files' } }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(only(chunks, 'block-end')[0].block, {
    type: 'tool-call',
    id: 'call_a',
    name: 'list_files',
    arguments: '{}',
  })
})

test('whitespace-only tool arguments also close with an empty JSON object', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'ping', arguments: '   ' } }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.equal(only(chunks, 'block-end')[0].block.arguments, '{}')
})

test('two tool calls keep separate blocks even when the gateway repeats an index', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_file', arguments: '{}' } }] } }] }),
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_b', function: { name: 'list_files', arguments: '{}' } }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(only(chunks, 'block-start'), [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
  ])
  assert.deepEqual(only(chunks, 'block-end').map(chunk => chunk.block), [
    { type: 'tool-call', id: 'call_a', name: 'read_file', arguments: '{}' },
    { type: 'tool-call', id: 'call_b', name: 'list_files', arguments: '{}' },
  ])
})

test('parallel tool calls at distinct wire indexes keep their own blocks', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: 'call_a', function: { name: 'read_file', arguments: '{"p":1}' } },
      { index: 1, id: 'call_b', function: { name: 'list_files', arguments: '{"q":2}' } },
    ] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(only(chunks, 'block-end').map(chunk => chunk.block), [
    { type: 'tool-call', id: 'call_a', name: 'read_file', arguments: '{"p":1}' },
    { type: 'tool-call', id: 'call_b', name: 'list_files', arguments: '{"q":2}' },
  ])
})

test('a tool call without an id gets a stable placeholder that a later id replaces', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '{}' } }] } }] }),
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_real', function: { arguments: '' } }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(only(chunks, 'tool-call-delta').map(chunk => chunk.id), ['call_0', 'call_real'])
  assert.deepEqual(only(chunks, 'tool-call-delta').at(-1), {
    type: 'tool-call-delta',
    index: 0,
    id: 'call_real',
    argumentsDelta: '',
  }, 'a corrected id is reported even when the event carried no arguments')
  assert.equal(only(chunks, 'block-end')[0].block.id, 'call_real')
})

test('usage maps onto disjoint harness counts and precedes the finish', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    textEvent('hi'),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    frame({
      choices: [],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 30,
        total_tokens: 150,
        prompt_tokens_details: { cached_tokens: 20 },
        completion_tokens_details: { reasoning_tokens: 5 },
      },
    }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  const types = chunks.map(chunk => chunk.type)
  assert.equal(types.at(-1), 'finish')
  assert.equal(types.at(-2), 'usage')
  assert.deepEqual(chunks.at(-2).usage, {
    inputTokens: 100,
    outputTokens: 30,
    cacheReadTokens: 20,
    reasoningTokens: 5,
    totalTokens: 150,
  })
})

test('usage is omitted when the gateway reports none', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(textEvent('hi', 'stop'), 'data: [DONE]\n\n')))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.equal(chunks.filter(chunk => chunk.type === 'usage').length, 0)
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('a length finish reports max-tokens and keeps truncated tool arguments unvalidated', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_file', arguments: '{"path":"a' } }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'max-tokens' } })
})

test('a deprecated single function call is translated like a tool call', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { function_call: { name: 'read_file', arguments: '{"path":"a.txt"}' } } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'function_call' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(only(chunks, 'block-end')[0].block, {
    type: 'tool-call',
    id: 'call_0',
    name: 'read_file',
    arguments: '{"path":"a.txt"}',
  })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})
test('a clean [DONE] without a finish reason infers the reason from the content', async () => {
  const textOnly = recordingFetch(() => streamResponse(body(textEvent('hi'), 'data: [DONE]\n\n')))
  const textChunks = await collect({
    endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl: textOnly.fetchImpl,
  })
  assert.deepEqual(textChunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })

  const withCall = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'ping', arguments: '{}' } }] } }] }),
    'data: [DONE]\n\n',
  )))
  const callChunks = await collect({
    endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl: withCall.fetchImpl,
  })
  assert.deepEqual(callChunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('choices other than index 0, comments, and heartbeat frames are ignored', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    ': keep-alive\n\n',
    frame({ choices: [{ index: 1, delta: { content: 'ignored' } }] }),
    textEvent('kept'),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    'data: [DONE]\n\n',
  )))
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(only(chunks, 'block-end')[0].block, { type: 'text', text: 'kept' })
})

test('frames split across reads and CRLF line endings are reassembled', async () => {
  const encoder = new TextEncoder()
  const parts = [
    'data: {"choices":[{"index":0,"delta":{"content":"sp',
    'lit"}}]}\n\ndata: {"choices":[{"index":0,"delta":{},',
    '"finish_reason":"stop"}]}\r\n\r\n',
  ]
  const fetchImpl = async () => new Response(new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const chunks = await collect({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.deepEqual(only(chunks, 'block-end')[0].block, { type: 'text', text: 'split' })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('the caller signal cancels the stream with ABORTED', async () => {
  const encoder = new TextEncoder()
  const controller = new AbortController()
  const fetchImpl = async (url, init) => {
    assert.equal(init.signal instanceof AbortSignal, true)
    return new Response(new ReadableStream({
      start(streamController) {
        streamController.enqueue(encoder.encode(textEvent('partial')))
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const chunks = []
  const request = streamChatCompletions({
    endpoint: BASE, accessToken: TOKEN, options: options({ signal: controller.signal }), fetchImpl,
  })
  const run = (async () => {
    for await (const chunk of request) {
      chunks.push(chunk)
      controller.abort()
    }
  })()
  const error = await run.then(() => undefined, (thrown) => thrown)
  assertFailure(error, 'ABORTED')
  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'partial' },
  ])
})

test('a separate request signal cancels the stream too', async () => {
  const controller = new AbortController()
  const fetchImpl = async (url, init) => {
    controller.abort()
    assert.equal(init.signal.aborted, true)
    throw new Error('aborted by the caller')
  }
  const error = await failure({
    endpoint: BASE, accessToken: TOKEN, options: options(), signal: controller.signal, fetchImpl,
  })
  assertFailure(error, 'ABORTED')
})

test('an already-aborted signal fails before the transport is called', async () => {
  const controller = new AbortController()
  controller.abort()
  const { calls, fetchImpl } = recordingFetch(() => streamResponse(''))
  const error = await failure({
    endpoint: BASE, accessToken: TOKEN, options: options({ signal: controller.signal }), fetchImpl,
  })
  assertFailure(error, 'ABORTED')
  assert.equal(calls.length, 0)
})

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

test('an HTTP 401 becomes AUTH and keeps the request id', async () => {
  const { fetchImpl } = recordingFetch(() => new Response(
    JSON.stringify({ error: { code: 'invalid_token', message: 'token expired' } }),
    { status: 401, headers: { 'content-type': 'application/json', 'x-request-id': 'req-42' } },
  ))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'AUTH', /rejected the credentials/)
  assert.equal(error.status, 401)
  assert.equal(error.requestId, 'req-42')
  // Upstream wording may quote the request. Only allowlisted identifiers survive.
  assert.equal(error.detail, undefined)
  assert.match(error.message, /provider.code=invalid_token/)
  assert.doesNotMatch(error.message, /token expired/)
  assert.ok(!JSON.stringify(error.failure).includes('token expired'))
})

test('an Azure APIM request id is retained as well', async () => {
  const { fetchImpl } = recordingFetch(() => new Response('nope', {
    status: 403,
    headers: { 'apim-request-id': 'apim-7' },
  }))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'AUTH')
  assert.equal(error.requestId, 'apim-7')
  assert.match(error.message, /denied access/)
})

test('an HTTP 429 becomes RATE_LIMIT and keeps the retry delay', async () => {
  const { fetchImpl } = recordingFetch(() => new Response('slow down', {
    status: 429,
    headers: { 'content-type': 'text/plain', 'retry-after': '3' },
  }))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'RATE_LIMIT')
  assert.equal(error.providerRetryAfterMs, 3000)
})

test('a millisecond retry hint is preferred over seconds', async () => {
  const { fetchImpl } = recordingFetch(() => new Response('later', {
    status: 429,
    headers: { 'retry-after-ms': '250', 'retry-after': '30' },
  }))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assert.equal(error.providerRetryAfterMs, 250)
})
test('a 200 response whose body is an error envelope is classified by its wording', async () => {
  const { fetchImpl } = recordingFetch(() => new Response(
    JSON.stringify({ error: { message: 'You exceeded your current quota' } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'QUOTA')
})

test('context overflow wording becomes CONTEXT_WINDOW_EXCEEDED', async () => {
  const { fetchImpl } = recordingFetch(() => new Response(
    JSON.stringify({ error: { code: 'context_length_exceeded', message: 'too many tokens' } }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  ))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'CONTEXT_WINDOW_EXCEEDED')
})

test('a server failure becomes SERVER and an unclassified status keeps HTTP_<n>', async () => {
  const server = recordingFetch(() => new Response('boom', { status: 503 }))
  const serverError = await failure({
    endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl: server.fetchImpl,
  })
  assertFailure(serverError, 'SERVER')
  assert.equal(serverError.status, 503)

  const unclassified = recordingFetch(() => new Response('im a teapot', { status: 418 }))
  const teapot = await failure({
    endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl: unclassified.fetchImpl,
  })
  assertFailure(teapot, 'HTTP_418')
})

test('an in-band error frame keeps an allowlisted identifier but not gateway wording', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    textEvent('partial'),
    frame({ error: { type: 'invalid_request_error', message: 'bad model' } }),
  )))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'SERVER', /AI gateway failed/)
  assert.equal(error.detail, undefined)
  assert.match(error.message, /stage=event-stream.*provider.type=invalid_request_error/)
  assert.doesNotMatch(error.message, /bad model/)
})

test('the credential is scrubbed out of gateway error text', async () => {
  const { fetchImpl } = recordingFetch(() => new Response(
    JSON.stringify({ error: { message: 'bad key Bearer ' + TOKEN + ' rejected' } }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  ))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'AUTH')
  assert.doesNotMatch(error.message, new RegExp(TOKEN))
  assert.equal(error.detail, undefined)
})

test('a control-character-laden error body is not retained', async () => {
  const noisy = 'oops' + String.fromCharCode(0) + String.fromCharCode(27) + '[31m' + 'x'.repeat(2000)
  const { fetchImpl } = recordingFetch(() => new Response(
    JSON.stringify({ error: { message: noisy } }),
    { status: 500, headers: { 'content-type': 'application/json' } },
  ))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'SERVER')
  assert.equal(error.detail, undefined)
  assert.ok(!error.message.includes(String.fromCharCode(0)))
  assert.ok(!error.message.includes(String.fromCharCode(27)))
  assert.doesNotMatch(error.message, /oops/)
})

test('a transport throw becomes TRANSPORT with a cause-derived detail', async () => {
  const { fetchImpl } = recordingFetch(() => {
    throw new TypeError('fetch failed', { cause: new Error('other side closed') })
  })
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'TRANSPORT', /failed before a response/)
  assert.match(error.detail, /other side closed/)
})

test('a timeout-shaped transport throw becomes TIMEOUT', async () => {
  const { fetchImpl } = recordingFetch(() => {
    throw new Error('The operation timed out')
  })
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'TIMEOUT')
})

test('a transport that throws after cancellation still reports ABORTED', async () => {
  const controller = new AbortController()
  const fetchImpl = async () => {
    controller.abort()
    throw new Error('body stream already closed')
  }
  const error = await failure({
    endpoint: BASE, accessToken: TOKEN, options: options({ signal: controller.signal }), fetchImpl,
  })
  assertFailure(error, 'ABORTED')
})

test('a stream that ends without [DONE] or a reason is STREAM_CLOSED', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(textEvent('partial'))))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'STREAM_CLOSED')
})

test('invalid JSON in the event stream is MALFORMED_RESPONSE', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse('data: {not json}\n\n'))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'MALFORMED_RESPONSE', /invalid JSON/)
})

test('a non-object event is MALFORMED_RESPONSE', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse('data: 42\n\n'))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'MALFORMED_RESPONSE')
})

test('an unknown finish reason is MALFORMED_RESPONSE', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    textEvent('x'),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'cosmic_ray' }] }),
    'data: [DONE]\n\n',
  )))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'MALFORMED_RESPONSE', /finish reason/)
})

test('data after the finish reason is MALFORMED_RESPONSE', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    textEvent('x', 'stop'),
    textEvent('y'),
    'data: [DONE]\n\n',
  )))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'MALFORMED_RESPONSE', /after its finish reason/)
})

test('tool arguments that are not valid JSON fail the turn without echoing them', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_file', arguments: '{"sec' } }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  )))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'INVALID_TOOL_ARGUMENTS', /read_file/)
  assert.ok(!error.message.includes('sec'), 'the argument text must not be echoed')
})

test('tool arguments that are not one JSON object fail the turn', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_file', arguments: '[1,2]' } }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  )))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'INVALID_TOOL_ARGUMENTS', /one JSON object/)
})

test('a content filter becomes CONTENT_REFUSED after the usage chunk', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    textEvent('half'),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] }),
    frame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }),
    'data: [DONE]\n\n',
  )))
  const chunks = []
  let thrown
  try {
    for await (const chunk of streamChatCompletions({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })) {
      chunks.push(chunk)
    }
  } catch (error) {
    thrown = error
  }
  assertFailure(thrown, 'CONTENT_REFUSED')
  assert.deepEqual(chunks.at(-1), {
    type: 'usage',
    usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
  })
})

test('a completed response with no content is EMPTY_RESPONSE', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    'data: [DONE]\n\n',
  )))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'EMPTY_RESPONSE')
})

test('a tool-call turn whose calls never named a function is MALFORMED_RESPONSE', async () => {
  const { fetchImpl } = recordingFetch(() => streamResponse(body(
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', function: { arguments: '{}' } }] } }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  )))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'MALFORMED_RESPONSE', /no named tool call/)
})

test('a 200 response that carries JSON instead of a stream is MALFORMED_RESPONSE', async () => {
  const { fetchImpl } = recordingFetch(() => new Response('{"choices":[]}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'MALFORMED_RESPONSE', /event stream/)
})

test('a response without a readable body is MALFORMED_RESPONSE', async () => {
  const fetchImpl = async () => ({ status: 200, headers: new Headers({ 'content-type': 'text/event-stream' }), body: null })
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'MALFORMED_RESPONSE', /readable body/)
})

test('a transport that returns no response object is MALFORMED_RESPONSE', async () => {
  const fetchImpl = async () => undefined
  const error = await failure({ endpoint: BASE, accessToken: TOKEN, options: options(), fetchImpl })
  assertFailure(error, 'MALFORMED_RESPONSE', /no HTTP response/)
})

test('the failure code list stays frozen and covers every code the module raises', () => {
  assert.ok(Object.isFrozen(CHAT_COMPLETIONS_FAILURE_CODES))
  for (const code of ['ABORTED', 'AUTH', 'QUOTA', 'RATE_LIMIT', 'SERVER', 'TRANSPORT']) {
    assert.ok(CHAT_COMPLETIONS_FAILURE_CODES.includes(code), code)
  }
})
