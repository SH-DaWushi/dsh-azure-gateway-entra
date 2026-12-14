import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { ChatCompletionsStreamError, streamChatCompletions } from '../stream.mjs'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/p0-main-request.json', import.meta.url), 'utf8'))
const endpoint = 'https://gateway.example.test/default/models/openai/v1/chat/completions'
const accessToken = 'offline-test-token'

function mainOptions() {
  return {
    provider: 'azure-gateway-entra',
    model: fixture.model.alias,
    system: 'Help the user with their request.',
    messages: structuredClone(fixture.history),
    tools: structuredClone(fixture.tools),
  }
}

function titleOptions() {
  return {
    provider: 'azure-gateway-entra',
    model: fixture.model.alias,
    system: 'Write a short title for the conversation.',
    messages: structuredClone(fixture.history.slice(0, 1)),
    maxTokens: fixture.titleRequest.maxTokens,
  }
}

/** Capture the exact POST body without contacting the gateway or requesting credentials. */
async function captureRequest(options, toolSupport = 'supported') {
  const bodies = []
  const stream = streamChatCompletions({
    endpoint,
    accessToken,
    options,
    // Opt in for the synthetic main wire-shape checks only; this does not
    // imply that an actual deployment supports function tools.
    modelCapabilities: { toolSupport },
    fetchImpl: async (_url, init) => {
      bodies.push(init.body)
      const completion = { choices: [{ index: 0, delta: { content: 'offline reply' }, finish_reason: 'stop' }] }
      return new Response(`data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  for await (const _chunk of stream) {
    // Drain the fake response; these tests concern the outbound body.
  }
  assert.equal(bodies.length, 1, 'expected exactly one POST to the fake fetch')
  assert.equal(typeof bodies[0], 'string', 'expected a JSON string body')
  return { body: JSON.parse(bodies[0]), bytes: Buffer.byteLength(bodies[0]) }
}

function assertTextMessages(messages, roles) {
  assert.deepEqual(messages.map(({ role }) => role), roles)
  messages.forEach(({ content }, index) => {
    assert.equal(typeof content, 'string', `messages[${index}].content must be a wire text string`)
  })
}

function assertNonBlankDescription(description, path) {
  assert.equal(typeof description, 'string', `${path}.description must be text`)
  assert.ok(description.trim().length > 0, `${path}.description must not be blank`)
}

/** Check the fixture's schema invariants at each schema node, not on property names or enum values. */
function assertSchemaInvariants(schema, path) {
  if (typeof schema === 'boolean') return
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), `${path} must be a schema`)
  for (const keyword of ['$ref', 'oneOf', 'anyOf', 'allOf']) {
    assert.ok(!Object.hasOwn(schema, keyword), `${path} must not declare ${keyword}`)
  }
  if (Object.hasOwn(schema, 'description')) assertNonBlankDescription(schema.description, path)
  if (Object.hasOwn(schema, 'required')) {
    assert.ok(Array.isArray(schema.required), `${path}.required must be an array`)
    for (const name of schema.required) {
      assert.ok(Object.hasOwn(schema.properties ?? {}, name), `${path}.required names missing property ${name}`)
    }
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type]
  if (types.includes('array')) {
    assert.ok(Object.hasOwn(schema, 'items'), `${path} is an array without items`)
  }
  for (const keyword of ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']) {
    for (const [name, child] of Object.entries(schema[keyword] ?? {})) {
      assertSchemaInvariants(child, `${path}.${keyword}.${name}`)
    }
  }
  for (const [name, child] of Object.entries(schema.dependencies ?? {})) {
    // Older drafts allow a dependencies entry to be a list of property names rather than a schema.
    if (!Array.isArray(child)) assertSchemaInvariants(child, `${path}.dependencies.${name}`)
  }
  for (const keyword of ['items', 'prefixItems', 'additionalProperties', 'additionalItems', 'contains',
    'propertyNames', 'not', 'if', 'then', 'else', 'unevaluatedProperties', 'unevaluatedItems']) {
    if (!Object.hasOwn(schema, keyword)) continue
    const child = schema[keyword]
    if (Array.isArray(child)) {
      child.forEach((item, index) => assertSchemaInvariants(item, `${path}.${keyword}[${index}]`))
    } else {
      assertSchemaInvariants(child, `${path}.${keyword}`)
    }
  }
}

test('P0 main request preserves the synthetic wire shape and aggregate tool payload size', async () => {
  const { body } = await captureRequest(mainOptions())
  assert.deepEqual(Object.keys(body).sort(), ['model', 'stream', 'stream_options', 'messages', 'tools'].sort())
  assert.equal(body.model, fixture.model.alias)
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
  assertTextMessages(body.messages, ['system', 'user', 'user', 'user', 'user', 'user'])
  assert.equal(body.tools.length, 39)

  // This is an aggregate size target, not a replay of original field bytes.
  const toolsBytes = Buffer.byteLength(JSON.stringify(body.tools))
  const expected = fixture.mainRequest.toolsBytes
  assert.ok(Math.abs(toolsBytes - expected) <= expected * 0.05,
    `tools payload: ${toolsBytes} bytes, expected ${expected} bytes ±5%`)

  body.tools.forEach((tool, index) => {
    const label = `tools[${index}]`
    assert.deepEqual(Object.keys(tool).sort(), ['function', 'type'], label)
    assert.equal(tool.type, 'function', label)
    assert.deepEqual(Object.keys(tool.function).sort(), ['description', 'name', 'parameters'], label)
    assert.match(tool.function.name, /^[A-Za-z0-9_-]{1,64}$/, `${label}.function.name`)
    assertNonBlankDescription(tool.function.description, `${label}.function`)
    assert.equal(tool.function.parameters.type, 'object', `${label}.function.parameters.type`)
  })
})

test('P0 title request stays small, omits tools, and carries the output cap', async () => {
  const { body, bytes } = await captureRequest(titleOptions(), 'unsupported')
  assert.ok(!Object.hasOwn(body, 'tools'))
  assert.equal(body.max_completion_tokens, 4096)
  assertTextMessages(body.messages, fixture.titleRequest.messageRoles)
  assert.ok(bytes < 2000, `title request must be under 2000 bytes; got ${bytes}`)
})

test('P0 main/title top-level keys differ only by tools and max_completion_tokens', async () => {
  const { body: main } = await captureRequest(mainOptions())
  const { body: title } = await captureRequest(titleOptions(), 'unsupported')
  const mainOnly = Object.keys(main).filter(key => !Object.hasOwn(title, key))
  const titleOnly = Object.keys(title).filter(key => !Object.hasOwn(main, key))
  assert.deepEqual(mainOnly, ['tools'])
  assert.deepEqual(titleOnly, ['max_completion_tokens'])
  for (const key of ['model', 'stream', 'stream_options']) {
    assert.deepEqual(main[key], title[key], key)
  }
})

test('P0 fixture tool schemas have valid required fields, array items, and descriptions', () => {
  assert.equal(fixture.tools.length, 39)
  for (const tool of fixture.tools) {
    assertNonBlankDescription(tool.description, tool.name)
    assertSchemaInvariants(tool.parameters, `${tool.name}.parameters`)
  }
})

test('P0 serialization does not silently drop or rewrite any fixture tool', async () => {
  const { body } = await captureRequest(mainOptions())
  const serialized = body.tools.map(tool => tool.function)
  assert.deepEqual(serialized.map(tool => tool.name), fixture.tools.map(tool => tool.name))
  serialized.forEach(({ name, description, parameters }, index) => {
    assert.equal(description, fixture.tools[index].description, `${name}.description`)
    assert.deepEqual(parameters, fixture.tools[index].parameters, `${name}.parameters`)
  })
})

test('P0 rejects all 39 fixture tools before fetch on a route that does not support them', () => {
  let fetchCalls = 0
  assert.throws(() => streamChatCompletions({
    endpoint,
    accessToken,
    options: mainOptions(),
    modelCapabilities: { toolSupport: 'unsupported' },
    fetchImpl: async () => { fetchCalls++ },
  }), (error) => {
    assert.ok(error instanceof ChatCompletionsStreamError)
    assert.equal(error.code, 'INVALID_CONFIG')
    assert.match(error.message, /does not support tool calls/i)
    assert.match(error.message, /Chat Completions/i)
    assert.match(error.message, /Responses API/i)
    assert.match(error.message, /not a gateway failure/i)
    return true
  })
  assert.equal(fetchCalls, 0)
})
