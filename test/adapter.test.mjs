import assert from 'node:assert/strict'
import { test } from 'node:test'

import { makeGatewayAdapter, mountGateway } from '../adapter.mjs'
import { normalizeConnections } from '../connections.mjs'
import { streamChatCompletions } from '../stream.mjs'

const tenantId = '11111111-1111-4111-8111-111111111111'
const clientId = '22222222-2222-4222-8222-222222222222'
const base = 'https://example-gateway.ai.gateway.azure.com/test-route/models/openai/v1'
const token = 'offline-token-never-logged'

/** Minimal stand-ins for the injected harness classes; this module must not import them. */
class FakeLlmError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'FakeLlmError'
    this.code = code
  }
  static fromFailure(failure) {
    return new FakeLlmError(failure.message, failure.code)
  }
}

class FakeLlmAdapter {}

/** One in-memory grant per session, with call counters the tests assert on. */
function sessionFactory() {
  const created = []
  function createSession({ client, tenantId: tenant, expectedUsername }) {
    const state = { client, tenant, expectedUsername, signedIn: false, tokenCalls: 0, signInCalls: 0, signOutCalls: 0 }
    created.push(state)
    return {
      async signIn() { state.signInCalls += 1; state.signedIn = true },
      signOut() { state.signOutCalls += 1; state.signedIn = false },
      snapshot: () => ({ configured: client !== undefined, signedIn: state.signedIn, username: state.username }),
      async token(signal) {
        state.tokenCalls += 1
        if (signal?.aborted) throw signal.reason ?? new Error('aborted')
        return state.signedIn ? token : undefined
      },
    }
  }
  return { created, createSession }
}

function entraClientFactory(created) {
  return options => {
    created.push(options)
    return Object.freeze({ signIn: async () => { throw new Error('no browser in tests') }, refresh: async () => { throw new Error('no refresh in tests') } })
  }
}

/** Transport stub that records requests and yields one text delta plus a finish. */
function recordingTransport() {
  const calls = []
  const fn = async function* transport(request) {
    calls.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  return { calls, fn }
}

/**
 * Transport stub that never settles until its request is cancelled.
 *
 * `started` resolves when the transport was actually entered, so a test can
 * await the transport barrier instead of polling in an unbounded loop that
 * would mask an earlier rejection.
 */
function hangingTransport() {
  const calls = []
  let markStarted
  const started = new Promise(resolve => { markStarted = resolve })
  const fn = async function* transport(request) {
    calls.push(request)
    markStarted()
    await new Promise((resolve, reject) => {
      if (request.signal.aborted) return reject(new Error('aborted'))
      request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  return { calls, fn, started }
}

/**
 * Await the transport barrier, but surface an early rejection instead of
 * hanging on the barrier: `pending` settles with the adapter's own error.
 */
function enterTransport(hanging, pending) {
  const observed = pending.then(
    () => { throw new Error('the request settled before the transport was entered') },
    error => { throw error },
  )
  // Mark `observed` handled: when the barrier wins, its later rejection is
  // asserted by the caller instead of surfacing as an unhandled rejection.
  observed.catch(() => {})
  return Promise.race([hanging.started, observed])
}

const textExchange = () => new Response(
  'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } },
)

/** Build a runtime around one raw connection list, with every dependency injected. */
function build(rawConnections, overrides = {}) {
  const sessions = sessionFactory()
  const clients = []
  const chat = overrides.chat ?? recordingTransport()
  const responses = overrides.responses ?? recordingTransport()
  const runtime = makeGatewayAdapter({
    LlmAdapter: FakeLlmAdapter,
    LlmError: FakeLlmError,
    authorize: overrides.authorize ?? (async () => true),
    connections: normalizeConnections({ connections: rawConnections }),
    createSession: sessions.createSession,
    createEntraClient: entraClientFactory(clients),
    transports: { chatCompletions: chat.fn, responses: responses.fn },
    attributionHeaders: () => ({ 'user-agent': 'offline-test' }),
    fetchImpl: overrides.fetchImpl,
    // An authorized local Desktop host by default; individual tests narrow it.
    ...(overrides.authorizeManagement === 'missing'
      ? {}
      : { authorizeManagement: overrides.authorizeManagement ?? (async () => true) }),
  })
  return { runtime, sessions, clients, chat, responses }
}

const raw = (id, overrides = {}) => ({
  id, name: `Connection ${id}`, tenantId, clientId, endpoint: base,
  models: [{ id: `${id}/model`, name: `${id} model` }],
  ...overrides,
})

const options = (provider, model) => ({
  provider,
  model,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
})

async function drain(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

async function signIn(state) {
  await state.signIn({ notify() {} })
}

test('only enabled connections are registered and the legacy route keeps its provider id', () => {
  const [legacy, alpha] = normalizeConnections({ connections: [raw('legacy'), raw('alpha')] })
  const { runtime } = build([], {})
  runtime.dispose()

  const legacyRuntime = build([raw('legacy'), raw('alpha', { enabled: false })])
  assert.deepEqual(legacyRuntime.runtime.providers, ['azure-gateway-entra'])
  assert.deepEqual([...legacyRuntime.runtime.sessions.keys()], ['azure-gateway-entra'])
  assert.equal(legacyRuntime.runtime.adapter.providerInfo('azure-gateway-entra').id, 'azure-gateway-entra')
  assert.equal(legacyRuntime.runtime.adapter.providerInfo('azure-gateway-entra').name, 'Connection legacy')
  assert.equal(legacy.provider, 'azure-gateway-entra')
  assert.equal(alpha.provider, 'azure-gateway-entra-alpha')
  legacyRuntime.runtime.dispose()
})

test('a refused host authorization does no credential work and no network work', async () => {
  for (const authorize of [async () => false, async () => undefined, async () => 'yes', async () => { throw new Error('boom') }]) {
    const { runtime, sessions, chat } = build([raw('alpha')], { authorize })
    assert.deepEqual(runtime.providers, ['azure-gateway-entra-alpha'])
    await assert.rejects(() => drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/model'))), error => {
      assert.ok(error instanceof FakeLlmError)
      assert.equal(error.code, 'AUTH')
      return true
    })
    assert.equal(sessions.created[0].tokenCalls, 0)
    assert.equal(chat.calls.length, 0)
    runtime.dispose()
  }
})

test('capability preflight rejects before the token is acquired', async () => {
  const { runtime, sessions, chat } = build([raw('alpha', {
    models: [{ id: 'alpha/model', name: 'alpha model', toolSupport: 'unsupported' }],
  })])
  const tool = { name: 't', description: 'd', parameters: { type: 'object', properties: {} } }
  await assert.rejects(
    () => drain(runtime.adapter.stream({ ...options('azure-gateway-entra-alpha', 'alpha/model'), tools: [tool] })),
    error => {
      assert.equal(error.code, 'INVALID_CONFIG')
      assert.match(error.message, /not a gateway failure/)
      return true
    },
  )
  assert.equal(sessions.created[0].tokenCalls, 0)
  assert.equal(chat.calls.length, 0)
  runtime.dispose()
})

test('each connection owns an isolated grant', async () => {
  const { runtime, sessions, chat } = build([raw('alpha'), raw('beta')])
  assert.deepEqual(runtime.providers, ['azure-gateway-entra-alpha', 'azure-gateway-entra-beta'])
  assert.equal(sessions.created.length, 2)
  assert.notEqual(sessions.created[0], sessions.created[1])

  await assert.rejects(() => drain(runtime.adapter.stream(options('azure-gateway-entra-beta', 'beta/model'))), error => {
    assert.equal(error.code, 'MISSING_CREDENTIAL')
    return true
  })
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))

  const chunks = await drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/model')))
  assert.equal(chunks.at(-1).type, 'finish')
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['ok'])
  assert.equal(chat.calls.length, 1)
  assert.equal(sessions.created[1].tokenCalls, 1)
  assert.equal(sessions.created[1].signInCalls, 0)
  assert.equal(runtime.sessions.get('azure-gateway-entra-alpha').account().signedIn, true)
  assert.equal(runtime.sessions.get('azure-gateway-entra-beta').account().signedIn, false)
  runtime.dispose()
})

test('the DSH model id stays exact on the request and only the wire model changes', async () => {
  const bodies = []
  const { runtime } = build([raw('alpha', {
    models: [{ id: 'alpha/dsh-id', alias: 'gateway-alias', name: 'alpha model', toolSupport: 'supported' }],
  })], {
    // The real Chat Completions transport builds the wire body from `wireModel`.
    fetchImpl: async (_url, init) => { bodies.push(JSON.parse(init.body)); return textExchange() },
    chat: { calls: [], fn: request => streamChatCompletions(request) },
  })
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  await drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/dsh-id')))
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].model, 'gateway-alias')
  runtime.dispose()
})

test('a responses route uses the responses transport and its own operation URL', async () => {
  const { runtime, responses, chat } = build([raw('alpha', {
    models: [{ id: 'alpha/resp', alias: 'gateway-resp', name: 'resp model', apiStyle: 'responses', toolSupport: 'supported' }],
  })])
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  await drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/resp')))
  assert.equal(chat.calls.length, 0)
  assert.equal(responses.calls.length, 1)
  const [request] = responses.calls
  assert.equal(request.endpoint, `${base}/responses`)
  assert.equal(request.wireModel, 'gateway-resp')
  assert.equal(request.options.model, 'alpha/resp')
  assert.equal(request.modelCapabilities.apiStyle, 'responses')
  runtime.dispose()
})

test('reasoning efforts project into DSH metadata and the wire effort', async () => {
  const { runtime } = build([raw('alpha', {
    models: [
      { id: 'alpha/legacy-effort', name: 'legacy', reasoningEffort: 'medium' },
      { id: 'alpha/list', name: 'list', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' },
      { id: 'alpha/none', name: 'none' },
    ],
  })])
  const legacy = await runtime.adapter.resolveModel('azure-gateway-entra-alpha', 'alpha/legacy-effort')
  assert.deepEqual(legacy.reasoning, { efforts: [{ id: 'medium', name: 'Medium' }], defaultEffort: 'medium' })
  const listed = await runtime.adapter.resolveModel('azure-gateway-entra-alpha', 'alpha/list')
  assert.deepEqual(listed.reasoning, {
    efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high',
  })
  const none = await runtime.adapter.resolveModel('azure-gateway-entra-alpha', 'alpha/none')
  assert.equal(none.reasoning, undefined)
  const catalogue = await runtime.adapter.listModels('azure-gateway-entra-alpha')
  assert.deepEqual(catalogue.map(entry => entry.id), ['alpha/legacy-effort', 'alpha/list', 'alpha/none'])
  runtime.dispose()
})

test('user-selected reasoning effort is sent with the same value the route declares', async () => {
  const { runtime, chat } = build([raw('alpha', {
    models: [{ id: 'alpha/list', name: 'list', reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' }],
  })])
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  await drain(runtime.adapter.stream({ ...options('azure-gateway-entra-alpha', 'alpha/list'), reasoningEffort: 'low' }))
  await drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/list')))
  assert.equal(chat.calls[0].modelCapabilities.reasoningEfforts.join(','), 'low,high')
  assert.equal(chat.calls[0].modelCapabilities.defaultReasoningEffort, 'high')
  assert.equal(chat.calls[0].options.reasoningEffort, 'low')
  assert.equal(chat.calls[1].modelCapabilities.defaultReasoningEffort, 'high')
  await assert.rejects(
    () => drain(runtime.adapter.stream({ ...options('azure-gateway-entra-alpha', 'alpha/list'), reasoningEffort: 'xhigh' })),
    error => error.code === 'INVALID_CONFIG',
  )
  assert.equal(chat.calls.length, 2)
  runtime.dispose()
})

test('disabling a connection retires its grant and cancels in-flight requests', async () => {
  const hanging = hangingTransport()
  const { runtime, sessions } = build([raw('alpha')], { chat: hanging })
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  const streaming = runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/model'))[Symbol.asyncIterator]()
  const first = streaming.next()
  await enterTransport(hanging, first)
  assert.equal(sessions.created[0].signedIn, true)

  const result = runtime.apply(normalizeConnections({ connections: [raw('alpha', { enabled: false })] }))
  assert.deepEqual(result.providers, [])
  assert.deepEqual(result.removed, ['azure-gateway-entra-alpha'])
  assert.equal(sessions.created[0].signedIn, false)
  assert.equal(sessions.created[0].signOutCalls, 1)
  await assert.rejects(() => first, error => error.code === 'ABORTED')
  assert.deepEqual(runtime.providers, [])
  assert.equal(runtime.sessions.size, 0)
  await assert.rejects(
    () => drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/model'))),
    error => {
      assert.equal(error.code, 'UNKNOWN_MODEL')
      assert.match(error.message, /disabled/)
      return true
    },
  )
  runtime.dispose()
})

test('an obsolete generation cannot dispatch or refresh after reconfiguration', async () => {
  const hanging = hangingTransport()
  const { runtime, sessions } = build([raw('alpha')], { chat: hanging })
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  const obsolete = runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/model'))[Symbol.asyncIterator]()
  const pending = obsolete.next()
  await enterTransport(hanging, pending)
  const before = sessions.created[0].tokenCalls

  // A runtime-relevant change (a new declared capability) replaces the generation.
  runtime.apply(normalizeConnections({ connections: [raw('alpha', {
    models: [{ id: 'alpha/model', name: 'alpha model', toolSupport: 'supported' }],
  })] }))
  await assert.rejects(() => pending, error => error.code === 'ABORTED')
  assert.equal(sessions.created[0].tokenCalls, before)
  assert.equal(sessions.created[0].signedIn, false)
  assert.equal(sessions.created.length, 2)
  // The retired session is unreachable from the live route set.
  await assert.rejects(
    () => drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/model'))),
    error => error.code === 'MISSING_CREDENTIAL',
  )
  runtime.dispose()
})

test('a display-only rename keeps the grant and updates the selector metadata', async () => {
  const { runtime, sessions } = build([raw('alpha')])
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  const result = runtime.apply(normalizeConnections({ connections: [raw('alpha', {
    name: 'Renamed connection', models: [{ id: 'alpha/model', name: 'Renamed model' }],
  })] }))
  assert.deepEqual(result, { providers: ['azure-gateway-entra-alpha'], added: [], replaced: [], removed: [] })
  assert.equal(sessions.created.length, 1)
  assert.equal(sessions.created[0].signOutCalls, 0)
  assert.equal(runtime.sessions.get('azure-gateway-entra-alpha').account().signedIn, true)
  assert.equal(runtime.adapter.providerInfo('azure-gateway-entra-alpha').name, 'Renamed connection')
  assert.equal((await runtime.adapter.listModels('azure-gateway-entra-alpha'))[0].name, 'Renamed model')
  runtime.dispose()
})

test('a prepared call pins its generation and refuses to dispatch after reconfiguration', async () => {
  const { runtime, chat } = build([raw('alpha')])
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  const prepared = await runtime.adapter.prepareCall('azure-gateway-entra-alpha', 'alpha/model')
  assert.equal(prepared.model.id, 'alpha/model')
  runtime.apply(normalizeConnections({ connections: [raw('alpha', {
    models: [{ id: 'alpha/model', name: 'alpha model', toolSupport: 'supported' }],
  })] }))
  await assert.rejects(
    () => drain(prepared.stream(options('azure-gateway-entra-alpha', 'alpha/model'))),
    error => {
      assert.equal(error.code, 'ABORTED')
      assert.match(error.message, /reconfigured/)
      return true
    },
  )
  assert.equal(chat.calls.length, 0)
  runtime.dispose()
})

test('a responses call carries an account-scoped replay scope and chat does not', async () => {
  const { runtime, responses, chat, sessions } = build([raw('alpha', {
    models: [
      { id: 'alpha/resp', alias: 'gateway-resp', name: 'resp', apiStyle: 'responses' },
      { id: 'alpha/chat', alias: 'gateway-chat', name: 'chat' },
    ],
  })])
  await assert.rejects(() => drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/resp'))),
    error => error.code === 'MISSING_CREDENTIAL')

  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  if (sessions.created[0].username === undefined) sessions.created[0].username = 'owner@example.invalid'
  await drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/resp')))
  await drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/chat')))

  const responseScope = responses.calls[0].replayScope
  assert.equal(typeof responseScope, 'string')
  assert.match(responseScope, /owner@example\.invalid/)
  assert.match(responseScope, /11111111-1111-4111-8111-111111111111/)
  // Chat Completions never replays provider state, so it carries no scope.
  assert.equal(chat.calls[0].replayScope, undefined)
  runtime.dispose()
})

test('a responses route without a signed-in account declares no replay scope', async () => {
  // The fixture session authenticates without exposing a username or objectId,
  // so an account identity is genuinely unavailable here.
  const { runtime, responses, sessions } = build([raw('alpha', {
    models: [{ id: 'alpha/resp', alias: 'gateway-resp', name: 'resp', apiStyle: 'responses' }],
  })])
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  assert.equal(sessions.created[0].username, undefined)
  await drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/resp')))
  // Unknown account identity disables replay rather than scoping it to everyone.
  assert.equal(responses.calls[0].replayScope, undefined)
  runtime.dispose()
})

test('an unchanged reconfiguration keeps the existing grant', async () => {
  const { runtime, sessions } = build([raw('alpha')])
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  const result = runtime.apply(normalizeConnections({ connections: [raw('alpha')] }))
  assert.deepEqual(result, { providers: ['azure-gateway-entra-alpha'], added: [], replaced: [], removed: [] })
  assert.equal(sessions.created.length, 1)
  assert.equal(sessions.created[0].signOutCalls, 0)
  assert.equal(runtime.sessions.get('azure-gateway-entra-alpha').account().signedIn, true)
  runtime.dispose()
})

test('dispose is idempotent and clears every grant without touching a default model', async () => {
  const { runtime, sessions } = build([raw('alpha'), raw('beta')])
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  await signIn(runtime.sessions.get('azure-gateway-entra-beta'))
  runtime.dispose()
  runtime.dispose()
  assert.deepEqual(runtime.providers, [])
  assert.equal(runtime.sessions.size, 0)
  for (const state of sessions.created) assert.equal(state.signedIn, false)
  assert.deepEqual(Object.keys(runtime).sort(),
    ['adapter', 'apply', 'describe', 'dispose', 'lastApply', 'providers', 'sessions', 'streamBound'])
})

test('account surfaces are plain closures bound to their own connection', async () => {
  const { runtime, sessions } = build([raw('alpha'), raw('beta')], { authorizeManagement: async () => true })
  const alpha = runtime.sessions.get('azure-gateway-entra-alpha')
  const beta = runtime.sessions.get('azure-gateway-entra-beta')
  assert.deepEqual(alpha.connection, { id: 'alpha', name: 'Connection alpha', enabled: true })
  assert.equal(alpha.account().configured, true)
  assert.equal(alpha.account().signedIn, false)

  await alpha.signIn({ notify() {} })
  assert.equal(alpha.account().signedIn, true)
  assert.equal(sessions.created[0].signInCalls, 1)
  assert.equal(beta.account().signedIn, false)

  await alpha.signOut()
  assert.equal(alpha.account().signedIn, false)
  assert.equal(runtime.sessions.get('azure-gateway-entra-alpha').account().signedIn, false)
  assert.equal(sessions.created[0].signOutCalls, 1)
  runtime.dispose()
})

test('management calls require the injected authorization check', async () => {
  const denied = build([raw('alpha')], { authorizeManagement: async () => false }).runtime
  await assert.rejects(() => denied.sessions.get('azure-gateway-entra-alpha').signIn({ notify() {} }),
    /not available for this request/)
  denied.dispose()

  const missing = build([raw('alpha')]).runtime
  missing.dispose()

  const unmanaged = build([raw('alpha')], { authorizeManagement: 'missing' }).runtime
  await assert.rejects(() => unmanaged.sessions.get('azure-gateway-entra-alpha').signOut(), /does not expose account management/)
  unmanaged.dispose()

  const throwing = build([raw('alpha')], { authorizeManagement: async () => { throw new Error('no peer') } }).runtime
  await assert.rejects(() => throwing.sessions.get('azure-gateway-entra-alpha').signIn({ notify() {} }),
    /not available for this request/)
  throwing.dispose()
})

test('management authorization reports the operation it guards', async () => {
  const seen = []
  const { runtime } = build([raw('alpha')], { authorizeManagement: async request => { seen.push(request); return true } })
  await runtime.sessions.get('azure-gateway-entra-alpha').signIn({ notify() {} })
  await runtime.sessions.get('azure-gateway-entra-alpha').signOut()
  assert.deepEqual(seen, [
    { kind: 'management', provider: 'azure-gateway-entra-alpha', operation: 'sign-in' },
    { kind: 'management', provider: 'azure-gateway-entra-alpha', operation: 'sign-out' },
  ])
  runtime.dispose()
})

test('inference authorization receives the exact route facts before any token work', async () => {
  const seen = []
  const { runtime } = build([raw('alpha')], {
    authorize: async request => { seen.push(request); return true },
  })
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  await drain(runtime.adapter.stream({ ...options('azure-gateway-entra-alpha', 'alpha/model'), sessionId: 'session-fixture' }))
  assert.deepEqual(seen, [{
    kind: 'inference', provider: 'azure-gateway-entra-alpha', connectionId: 'alpha',
    modelId: 'alpha/model', alias: 'alpha/model', apiStyle: 'chat-completions', sessionId: 'session-fixture',
  }])
  assert.equal(runtime.sessions.get('azure-gateway-entra-alpha').account().signedIn, true)
  runtime.dispose()
})

test('an unknown or disabled route fails with UNKNOWN_MODEL and never authorizes', async () => {
  const authorize = async () => { throw new Error('authorize must not run for an unknown route') }
  const { runtime } = build([raw('alpha')], { authorize })
  await assert.rejects(() => drain(runtime.adapter.stream(options('azure-gateway-entra-ghost', 'alpha/model'))), error => {
    assert.equal(error.code, 'UNKNOWN_MODEL')
    return true
  })
  await assert.rejects(() => drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'ghost/model'))), error => {
    assert.equal(error.code, 'UNKNOWN_MODEL')
    return true
  })
  assert.equal(await runtime.adapter.listModels('azure-gateway-entra-ghost').then(list => list.length), 0)
  assert.equal(runtime.describe('azure-gateway-entra-ghost'), undefined)
  assert.deepEqual(runtime.describe('azure-gateway-entra-alpha').models.map(model => model.alias), ['alpha/model'])
  runtime.dispose()
})

test('a missing authorize dependency is refused instead of defaulting open', () => {
  assert.throws(() => makeGatewayAdapter({
    LlmAdapter: FakeLlmAdapter, LlmError: FakeLlmError, connections: [],
  }), /requires authorize/)
  assert.throws(() => makeGatewayAdapter({
    LlmAdapter: FakeLlmAdapter, LlmError: FakeLlmError, connections: [], authorize: true,
  }), /requires authorize/)
})

test('a prompt carrying a non-owner principal is refused before any credential work', async () => {
  const { runtime, sessions, chat } = build([raw('alpha')])
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  // DSH records `principal` only for a caller that is not the local owner.
  const foreign = {
    provider: 'azure-gateway-entra-alpha',
    model: 'alpha/model',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'owner prompt' }] },
      { role: 'user', content: [{ type: 'text', text: 'remote prompt' }], source: { kind: 'user', principal: { kind: 'remote' } } },
    ],
  }
  const before = sessions.created[0].tokenCalls
  await assert.rejects(() => drain(runtime.adapter.stream(foreign)), error => {
    assert.equal(error.code, 'AUTH')
    assert.match(error.message, /one local user/)
    return true
  })
  assert.equal(sessions.created[0].tokenCalls, before)
  assert.equal(chat.calls.length, 0)

  // The owner's own history keeps working: no principal means owner.
  await drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/model')))
  assert.equal(chat.calls.length, 1)
  runtime.dispose()
})

test('an explicit owner principal is still refused rather than assumed safe', async () => {
  const { runtime, chat } = build([raw('alpha')])
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  await assert.rejects(() => drain(runtime.adapter.stream({
    provider: 'azure-gateway-entra-alpha',
    model: 'alpha/model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user', principal: { kind: 'owner' } } }],
  })), error => error.code === 'AUTH')
  assert.equal(chat.calls.length, 0)
  runtime.dispose()
})

test('cancelling one connection leaves the others signed in and usable', async () => {
  const { runtime, sessions } = build([raw('alpha'), raw('beta')])
  await signIn(runtime.sessions.get('azure-gateway-entra-alpha'))
  await signIn(runtime.sessions.get('azure-gateway-entra-beta'))
  runtime.sessions.get('azure-gateway-entra-alpha').cancelRequests()
  assert.equal(runtime.sessions.get('azure-gateway-entra-alpha').account().signedIn, true)
  await drain(runtime.adapter.stream(options('azure-gateway-entra-alpha', 'alpha/model')))
  await drain(runtime.adapter.stream(options('azure-gateway-entra-beta', 'beta/model')))
  assert.equal(sessions.created[0].tokenCalls, 1)
  assert.equal(sessions.created[1].tokenCalls, 1)
  runtime.dispose()
})

test('mount registers only enabled routes, tolerates an empty topology and replaces on apply', () => {
  const calls = []
  const effects = []
  const ctx = {
    llm: {
      registerAdapter(providers, adapter) {
        calls.push({ kind: 'register', providers: [...providers], adapter })
        return Object.assign(() => calls.push({ kind: 'dispose' }), {
          replace(next) { calls.push({ kind: 'replace', providers: [...next] }) },
        })
      },
    },
    effect(setup) { effects.push(setup); return () => {} },
  }
  const deps = {
    LlmAdapter: FakeLlmAdapter, LlmError: FakeLlmError, authorize: async () => true,
    createSession: sessionFactory().createSession,
    createEntraClient: entraClientFactory([]),
    transports: { chatCompletions: recordingTransport().fn, responses: recordingTransport().fn },
  }

  const empty = mountGateway({ ctx, ...deps, connections: [] })
  assert.deepEqual(calls, [])
  empty.apply(normalizeConnections({ connections: [raw('alpha')] }))
  assert.deepEqual(calls.map(call => call.kind), ['register'])
  assert.deepEqual(calls[0].providers, ['azure-gateway-entra-alpha'])

  empty.apply(normalizeConnections({ connections: [raw('alpha', { enabled: false })] }))
  assert.deepEqual(calls.at(-1), { kind: 'replace', providers: [] })

  // Disposal is owned by the plugin effect, not by mount itself.
  assert.equal(effects.length, 1)
  effects[0]()
  assert.equal(empty.sessions.size, 0)
  empty.dispose()
})

test('mount refuses an account connector without a management authorization check', () => {
  const ctx = { llm: { registerAdapter: () => Object.assign(() => {}, { replace() {} }) }, effect: () => () => {} }
  const base = {
    LlmAdapter: FakeLlmAdapter, LlmError: FakeLlmError, authorize: async () => true,
    createSession: sessionFactory().createSession,
    createEntraClient: entraClientFactory([]),
    transports: { chatCompletions: recordingTransport().fn, responses: recordingTransport().fn },
    connections: normalizeConnections({ connections: [raw('alpha')] }),
  }
  assert.throws(() => mountGateway({
    ctx, ...base, registerConnector: () => () => {}, packageName: '@local/test', connectorContext: {},
  }), /management authorization/)
  assert.throws(() => mountGateway({ ctx, ...base, registerConnector: () => () => {} }), /management authorization/)
})

test('mount registers one connector per enabled connection when authorized', () => {
  const keys = []
  const ctx = { llm: { registerAdapter: () => Object.assign(() => {}, { replace() {} }) }, effect: () => () => {} }
  const runtime = mountGateway({
    ctx,
    LlmAdapter: FakeLlmAdapter,
    LlmError: FakeLlmError,
    authorize: async () => true,
    authorizeManagement: async () => true,
    connections: normalizeConnections({ connections: [raw('alpha'), raw('beta', { enabled: false })] }),
    createSession: sessionFactory().createSession,
    createEntraClient: entraClientFactory([]),
    transports: { chatCompletions: recordingTransport().fn, responses: recordingTransport().fn },
    registerConnector: (_ctx, options) => { keys.push(options.key); return () => {} },
    packageName: '@local/test',
    connectorContext: {},
  })
  assert.deepEqual(keys, ['azure-gateway-entra-alpha'])
  runtime.dispose()
})
