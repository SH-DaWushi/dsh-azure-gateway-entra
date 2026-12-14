/**
 * Offline tests for the Client half (`client.js`).
 *
 * The bundle is a plain-JS lazy factory for `window.__ModuleLoader__`, so these
 * tests install that global, import the file as a side effect, and exercise the
 * factory through its `__test` surface. The Panel wiring tests drive hooks,
 * buttons and poll callbacks without a DOM, network or DSH runtime:
 *
 *   node --test test/client.test.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as flushPromises } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import test from 'node:test'

const here = path.dirname(fileURLToPath(import.meta.url))
const sourcePath = path.join(here, '..', 'client.js')
const source = readFileSync(sourcePath, 'utf8')

/** Minimal React stub: the factory only builds elements inside components. */
const reactStub = {
  createElement: () => null,
  Fragment: Symbol('Fragment'),
  useId: () => 'test-id',
  useState: value => [typeof value === 'function' ? value() : value, () => {}],
  useRef: value => ({ current: value === undefined ? null : value }),
  useEffect: () => {},
}

/** Capture the registration the bundle hands to the module loader. */
let registration
globalThis.window = {
  __ModuleLoader__: {
    load(value) {
      registration = value
    },
  },
}

await import('../client.js')

assert.ok(registration, 'client.js must register through window.__ModuleLoader__')
const plugin = registration.factory(specifier => {
  assert.equal(specifier, 'react', 'the factory only requires React from the module table')
  return reactStub
})
const T = plugin.__test

test('the bundle registers one lazy factory under its package name', () => {
  assert.equal(registration.id, '@local/dsh-azure-gateway-entra')
  assert.equal(typeof registration.factory, 'function')
})

test('the plugin injects only the slot registry and the Connection carrier', () => {
  assert.deepEqual(plugin.inject, ['slots', 'connection'])
  assert.equal(typeof plugin.apply, 'function')
})

test('uses the plugin configuration slot and retains the legacy Models footer', () => {
  const injected = []
  const registered = []
  const ctx = {
    get: () => undefined,
    effect: () => () => {},
    slots: {
      inject(key, callback) {
        injected.push(key)
        return callback()
      },
      register(spec, component) {
        registered.push({ spec, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  assert.deepEqual(injected, ['settings.models.footer', 'plugins.bundle.config'])
  assert.equal(registered.length, 2)
  assert.equal(registered[0].spec.name, 'settings.models.footer')
  assert.equal(registered[0].spec.id, 'azure-gateway-entra')
  assert.equal(typeof registered[0].spec.order, 'number')
  assert.equal(typeof registered[0].spec.label, 'function')
  assert.equal(typeof registered[0].component, 'function')
  assert.equal(registered[1].spec.key, '@local/dsh-azure-gateway-entra')
})

test('the panel speaks only to its own authenticated channel', () => {
  assert.equal(T.CHANNEL, '/azure-gateway-entra')
  assert.equal(T.ENDPOINT, 'configure')
  // The shared `/api` channel has a single owner in DSH; this plugin must not use it.
  assert.notEqual(T.CHANNEL, '/api')
})

test('management is refused outright on a served web page', () => {
  assert.equal(T.isDesktopSurface({ protocol: 'dsh-app:', host: 'app', hostname: 'app' }), true)
  assert.equal(T.isDesktopSurface({ protocol: 'https:', host: '127.0.0.1:20881', hostname: '127.0.0.1' }), false)
  assert.equal(T.isDesktopSurface({ protocol: 'http:', host: '127.0.0.1:20881', hostname: '127.0.0.1' }), false)
  // Same scheme, wrong host: not the packaged shell this panel was built for.
  assert.equal(T.isDesktopSurface({ protocol: 'dsh-app:', host: 'other', hostname: 'other' }), false)
  assert.equal(T.isDesktopSurface(undefined), false)
  assert.equal(T.isDesktopSurface(null), false)
  assert.equal(T.isDesktopSurface({}), false)
})

test('account reads never advance the revision of the configuration draft', () => {
  const newer = { revision: 'newer', connections: [{ id: 'other-tab' }], accounts: { work: { pending: true } } }
  assert.deepEqual(T.accountUpdate('original', newer), { kind: 'conflict' })
  assert.deepEqual(T.accountUpdate(undefined, newer), { kind: 'ignore' })
  assert.deepEqual(T.accountUpdate('newer', newer), { kind: 'accounts', accounts: newer.accounts })
})

test('a blocked surface never asks the Host, even with a live carrier', async () => {
  let calls = 0
  const carrier = { rpc: { call: async () => { calls += 1; return { ok: true, value: {} } } } }
  const call = T.makeCall(carrier, false)
  const result = await call('read', {}, undefined)
  assert.equal(calls, 0, 'no request may leave a non-desktop page')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'unavailable')
})

test('call() sends { action, ...input } to the dedicated channel and unwraps success', async () => {
  const seen = []
  const carrier = {
    rpc: {
      async call(channel, endpoint, payload, signal) {
        seen.push({ channel, endpoint, payload, signal })
        return { ok: true, value: { revision: 'r1', connections: [], accounts: {} } }
      },
    },
  }
  const call = T.makeCall(carrier, true)
  const signal = new AbortController().signal
  const result = await call('save', { revision: 'r1', connections: [] }, signal)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].channel, '/azure-gateway-entra')
  assert.equal(seen[0].endpoint, 'configure')
  assert.deepEqual(seen[0].payload, { action: 'save', revision: 'r1', connections: [] })
  assert.equal(seen[0].signal, signal)
  assert.equal(result.ok, true)
  assert.equal(result.value.revision, 'r1')
})

test('sign-in and sign-out carry only the connection id', async () => {
  const payloads = []
  const carrier = { rpc: { call: async (_c, _e, payload) => { payloads.push(payload); return { ok: true, value: {} } } } }
  const call = T.makeCall(carrier, true)
  await call('sign-in', { id: 'work' })
  await call('sign-out', { id: 'work' })
  await call('cancel', { id: 'work' })
  assert.deepEqual(payloads, [
    { action: 'sign-in', id: 'work' },
    { action: 'sign-out', id: 'work' },
    { action: 'cancel', id: 'work' },
  ])
})

const authorizationUrl = 'https://login.microsoftonline.com/11111111-1111-1111-1111-111111111111/oauth2/v2.0/authorize?state=fixture'
const signInWaiting = { work: { pending: true } }
const signInReady = { work: { pending: true, authorizationUrl } }
const NO_WARNING = () => assert.fail('no open warning expected')

function signInSnapshot(accounts) {
  return { ok: true, value: { revision: 'fixture', connections: [], accounts } }
}

function mockOpen(t, launch) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'open')
  const calls = []
  Object.defineProperty(globalThis, 'open', {
    configurable: true,
    value: (...args) => {
      calls.push(args)
      return launch(...args)
    },
  })
  t.after(() => {
    if (previous === undefined) delete globalThis.open
    else Object.defineProperty(globalThis, 'open', previous)
  })
  return calls
}

/** Run the actual Panel and commit its queued effects between test interactions. */
function mountPanel(t, call) {
  const hooks = []
  const timers = new Map()
  let timerId = 0
  let index = 0
  let effects = []
  let tree
  const react = {
    ...reactStub,
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const slot = index++
      const state = hooks[slot] ??= { value: typeof initial === 'function' ? initial() : initial }
      return [state.value, next => { state.value = typeof next === 'function' ? next(state.value) : next }]
    },
    useRef(initial) {
      return hooks[index++] ??= { current: initial }
    },
    useEffect(effect, deps) {
      const slot = index++
      const old = hooks[slot]
      if (old?.deps.length === deps.length && deps.every((value, i) => Object.is(value, old.deps[i]))) return
      effects.push(() => {
        old?.cleanup?.()
        hooks[slot] = { deps, cleanup: effect() }
      })
    },
  }
  const { Panel } = registration.factory(() => react).__test
  t.mock.method(globalThis, 'setTimeout', callback => {
    timers.set(++timerId, callback)
    return timerId
  })
  t.mock.method(globalThis, 'clearTimeout', id => { timers.delete(id) })
  t.after(() => { for (const hook of hooks) hook?.cleanup?.() })

  function* elements(value) {
    if (Array.isArray(value)) {
      for (const item of value) yield* elements(item)
    } else if (value?.children) {
      yield value
      yield* elements(value.children)
    }
  }

  return {
    commit() {
      index = 0
      effects = []
      tree = Panel({ allowed: true, call, t: key => T.STRINGS.en[key] })
      for (const run of effects) run()
    },
    button(label) {
      return [...elements(tree)].find(node => node.type === 'button'
        && (node.children.includes(label) || node.props?.['aria-label'] === label))
    },
    checkbox(label) {
      const nodes = [...elements(tree)]
      const owner = nodes.find(node => node.type === 'label' && node.children.some(child => child?.children?.includes(label)))
      return nodes.find(node => node.type === 'input' && node.props.id === owner?.props.htmlFor)
    },
    hasCopy(message) {
      return [...elements(tree)].some(node => node.children.includes(message))
    },
    click(label) {
      const button = this.button(label)
      assert.ok(button && !button.props.disabled, `expected enabled button: ${label}`)
      button.props.onClick()
    },
    poll() {
      assert.equal(timers.size, 1, 'the Panel must schedule exactly one pending read')
      const [[id, tick]] = timers
      timers.delete(id)
      return tick()
    },
  }
}

function pendingSignInPanel(t, { readPending, cancel }) {
  const requests = []
  const snapshot = account => ({ ok: true, value: {
    revision: 'fixture',
    connections: [{ id: 'work', name: 'Work gateway', clientId: '22222222-2222-2222-2222-222222222222', models: [] }],
    accounts: { work: { configured: true, ...account } },
  } })
  const panel = mountPanel(t, async (action, input) => {
    requests.push({ action, ...input })
    if (action === 'read') return requests.length === 1 ? snapshot({ pending: false }) : readPending(snapshot)
    if (action === 'sign-in') return snapshot({ pending: true })
    if (action === 'cancel') return cancel(snapshot)
    assert.fail(`unexpected action: ${action}`)
  })
  return { panel, requests }
}

test('Panel opens the authorization URL exactly once across repeated polling reads', async t => {
  const calls = mockOpen(t, () => ({}))
  const { panel, requests } = pendingSignInPanel(t, { readPending: snapshot => snapshot(signInReady.work) })
  panel.commit()
  await flushPromises()
  panel.commit()
  panel.click('Work gateway')
  panel.commit()
  panel.click(T.STRINGS.en.signIn)
  await flushPromises()
  panel.commit()
  assert.equal(calls.length, 0, 'the sign-in reply has no authorization URL')

  await panel.poll()
  panel.commit()
  assert.ok(panel.button(T.STRINGS.en.reopenSignIn), 'the polled URL reached the account controls')
  assert.deepEqual(calls, [[authorizationUrl, '_blank', 'noopener,noreferrer']])
  await panel.poll()
  panel.commit()
  assert.equal(calls.length, 1)
  assert.deepEqual(requests, [{ action: 'read' }, { action: 'sign-in', id: 'work' }, { action: 'read' }, { action: 'read' }])
})

test('Panel cancellation disarms an in-flight poll before the cancel RPC settles', async t => {
  const calls = mockOpen(t, () => ({}))
  const readReply = Promise.withResolvers()
  const cancelReply = Promise.withResolvers()
  const { panel, requests } = pendingSignInPanel(t, {
    readPending: async snapshot => snapshot(await readReply.promise),
    cancel: async snapshot => snapshot(await cancelReply.promise),
  })
  panel.commit()
  await flushPromises()
  panel.commit()
  panel.click('Work gateway')
  panel.commit()
  panel.click(T.STRINGS.en.signIn)
  await flushPromises()
  panel.commit()

  const read = panel.poll()
  panel.click(T.STRINGS.en.cancelSignIn)
  // Deliver the read before committing cancellation, so its effect is still active.
  readReply.resolve(signInReady.work)
  await read
  panel.commit()
  assert.ok(panel.button(T.STRINGS.en.reopenSignIn), 'the in-flight read reached the account controls')
  assert.equal(calls.length, 0, 'the cancel click already disarmed automatic opening')

  cancelReply.resolve({ pending: false })
  await flushPromises()
  panel.commit()
  assert.ok(panel.button(T.STRINGS.en.signIn))
  assert.equal(calls.length, 0)
  assert.deepEqual(requests, [{ action: 'read' }, { action: 'sign-in', id: 'work' }, { action: 'read' }, { action: 'cancel', id: 'work' }])
})

test('Panel only enables available per-gateway opt-in and does not confirm a failed clear', async t => {
  const copy = T.STRINGS.en
  const requests = []
  const clientId = '22222222-2222-4222-8222-222222222222'
  const enabled = { configured: true, rememberLoginAvailable: true }
  let optedIn = false
  const panel = mountPanel(t, async (action, input) => {
    requests.push({ action, ...input })
    if (action === 'remember-login' && !input.enabled) return { ok: false, error: { code: 'remember-login-clear-failed' } }
    if (action === 'remember-login') optedIn = true
    else assert.equal(action, 'read')
    return { ok: true, value: {
      revision: optedIn ? 'new' : 'initial',
      accounts: { work: { ...enabled, ...(optedIn ? { rememberLoginStatus: 'not-stored' } : {}) }, old: { configured: true } },
      connections: [
        { id: 'work', name: 'Work gateway', clientId, models: [], ...(optedIn ? { rememberLogin: true } : {}) },
        { id: 'old', name: 'Old Desktop', clientId, models: [] },
      ],
    } }
  })
  panel.commit()
  await flushPromises()
  panel.commit()
  panel.click('Old Desktop')
  panel.commit()
  assert.equal(panel.checkbox(copy.rememberLogin).props.disabled, true)
  assert.equal(panel.hasCopy(copy.rememberLoginUnavailable), true)
  assert.equal(panel.button(copy.signIn).props.disabled, false)
  panel.click('Work gateway')
  panel.commit()
  assert.equal(panel.checkbox(copy.rememberLogin).props.checked, false)
  assert.equal(panel.checkbox(copy.rememberLogin).props.disabled, false)
  panel.checkbox(copy.rememberLogin).props.onChange({ target: { checked: true } })
  await flushPromises()
  panel.commit()
  assert.equal(panel.checkbox(copy.rememberLogin).props.checked, true)
  assert.equal(panel.hasCopy(copy.rememberNotStored), true)
  assert.equal(panel.hasCopy(copy.rememberStored), false)
  panel.checkbox(copy.rememberLogin).props.onChange({ target: { checked: false } })
  await flushPromises()
  panel.commit()
  assert.equal(panel.checkbox(copy.rememberLogin).props.checked, true)
  assert.equal(panel.hasCopy(copy.rememberLoginClearFailed), true)
  assert.equal(panel.hasCopy(copy.rememberDisabled), false)
  assert.deepEqual(requests, [{ action: 'read' },
    { action: 'remember-login', id: 'work', enabled: true, revision: 'initial' },
    { action: 'remember-login', id: 'work', enabled: false, revision: 'new' }])
})

test('an accepted sign-in click opens its URL once, even if it appears in repeated reads', async t => {
  let focused = 0
  const calls = mockOpen(t, () => ({ focus: () => { focused += 1 } }))
  const attempts = new Map()
  let accept
  const signal = new AbortController().signal
  const click = T.requestSignIn(attempts, 'work', async (action, input, requestSignal) => {
    assert.equal(action, 'sign-in')
    assert.deepEqual(input, { id: 'work' })
    assert.equal(requestSignal, signal)
    return new Promise(resolve => { accept = () => resolve(signInSnapshot(signInWaiting)) })
  }, signal)
  T.autoOpenSignIn(attempts, attempts.get('work'), signInReady, NO_WARNING)
  assert.equal(calls.length, 0, 'a pending flow from before the Host accepts this click is ignored')
  accept()
  const { attempt, result } = await click
  T.autoOpenSignIn(attempts, attempt, result.value.accounts, NO_WARNING)
  T.autoOpenSignIn(attempts, attempt, { ...signInWaiting, other: signInReady.work }, NO_WARNING)
  assert.equal(calls.length, 0, 'wait for this connection, not another pending account')
  T.autoOpenSignIn(attempts, attempt, signInReady, NO_WARNING)
  T.autoOpenSignIn(attempts, attempt, signInReady, NO_WARNING)

  assert.deepEqual(calls, [[authorizationUrl, '_blank', 'noopener,noreferrer']])
  assert.equal(focused, 1)
})

test('a cancelled sign-in never opens from a late read; a new click can still open once', async t => {
  const calls = mockOpen(t, () => ({}))
  const attempts = new Map()
  const request = () => T.requestSignIn(attempts, 'work', async () => signInSnapshot(signInWaiting), new AbortController().signal)
  const { attempt } = await request()
  T.autoOpenSignIn(attempts, attempt, signInWaiting, NO_WARNING)
  attempts.delete('work') // Cancel is disarmed before its RPC returns.
  T.autoOpenSignIn(attempts, attempt, signInReady, NO_WARNING)
  assert.equal(calls.length, 0)

  const { attempt: retry } = await request()
  T.autoOpenSignIn(attempts, attempt, signInReady, NO_WARNING)
  assert.equal(calls.length, 0, 'a read from the cancelled click cannot consume the new click')
  const retryUrl = authorizationUrl + '-retry'
  const retryReady = { work: { pending: true, authorizationUrl: retryUrl } }
  T.autoOpenSignIn(attempts, retry, retryReady, NO_WARNING)
  T.autoOpenSignIn(attempts, retry, retryReady, NO_WARNING)
  assert.deepEqual(calls.map(([url]) => url), [retryUrl])
})

test('sign-in clicks on two connections can each open their own URL once', async t => {
  const calls = mockOpen(t, () => ({}))
  const attempts = new Map()
  const request = id => T.requestSignIn(attempts, id, async () => signInSnapshot({ [id]: { pending: true } }), new AbortController().signal)
  const { attempt: work } = await request('work')
  const { attempt: other } = await request('other')
  const otherUrl = authorizationUrl + '-other'
  const both = { ...signInReady, other: { pending: true, authorizationUrl: otherUrl } }
  for (const attempt of [work, other, work, other]) T.autoOpenSignIn(attempts, attempt, both, NO_WARNING)
  assert.deepEqual(calls.map(([url]) => url), [authorizationUrl, otherUrl])
})

test('a finished sign-in or a manual open disarms the original automatic open', t => {
  const calls = mockOpen(t, () => ({}))
  const timedOut = { id: 'work', accepted: true }
  const attempts = new Map([['work', timedOut]])
  T.autoOpenSignIn(attempts, timedOut, signInWaiting, NO_WARNING)
  T.autoOpenSignIn(attempts, timedOut, { work: { pending: false, error: 'fixture timeout' } }, NO_WARNING)
  T.autoOpenSignIn(attempts, timedOut, signInReady, NO_WARNING)
  assert.equal(calls.length, 0)

  const manual = { id: 'work', accepted: true }
  attempts.set('work', manual)
  attempts.delete('work')
  assert.equal(T.openAuthorization(authorizationUrl), 'opened')
  T.autoOpenSignIn(attempts, manual, signInReady, NO_WARNING)
  assert.equal(calls.length, 1, 'only the manual open reaches window.open')
})

for (const result of [null, undefined]) {
  test(`an unconfirmed open (${result}) shows retry instructions and keeps the reopen button`, t => {
    const handedOff = []
    const calls = mockOpen(t, url => {
      handedOff.push(url) // Desktop can hand off externally without returning a window.
      return result
    })
    const warnings = []
    const attempt = { id: 'work', accepted: true }
    const attempts = new Map([['work', attempt]])
    const onUnconfirmed = id => warnings.push(id)
    T.autoOpenSignIn(attempts, attempt, signInReady, onUnconfirmed)
    T.autoOpenSignIn(attempts, attempt, signInReady, onUnconfirmed)
    assert.equal(calls.length, 1, 'a nullish return must not trigger a second automatic open')
    assert.deepEqual(handedOff, [authorizationUrl])
    assert.deepEqual(warnings, ['work'])
    for (const language of ['en', 'zh']) {
      const dictionary = T.STRINGS[language]
      const copy = T.signInPageCopy(true, warnings.includes('work'), key => dictionary[key])
      assert.equal(copy.button, dictionary.reopenSignIn)
      assert.equal(copy.warning, dictionary.signInOpenUnconfirmed)
      assert.ok(copy.warning.includes(copy.button), 'the warning points to the available button')
    }
  })
}

test('authorization opens only the existing Microsoft allowlist, even when automatic', t => {
  const calls = mockOpen(t, () => ({}))
  for (const url of [
    authorizationUrl.replace('https:', 'http:'),
    authorizationUrl.replace('login.microsoftonline.com', 'example.invalid'),
    authorizationUrl.replace('login.microsoftonline.com', 'login.microsoftonline.com:1234'),
    authorizationUrl.replace('https://', 'https://fixture:fixture@'),
    authorizationUrl + '#fixture',
    authorizationUrl.replace('/authorize?', '/other?'),
    'not a URL',
  ]) {
    const attempt = { id: 'work', accepted: true }
    T.autoOpenSignIn(new Map([['work', attempt]]), attempt, { work: { pending: true, authorizationUrl: url } }, NO_WARNING)
  }
  assert.deepEqual(calls, [])
})

test('a failure envelope keeps only the recognized code and discards diagnostic details', async () => {
  const carrier = {
    rpc: {
      call: async () => ({
        ok: false,
        error: { code: 'conflict', message: 'revision mismatch', details: { path: 'C:/secret/profile/cordis.patch.yml' } },
      }),
    },
  }
  const call = T.makeCall(carrier, true)
  const result = await call('save', {})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'conflict')
  assert.deepEqual(result.error, { code: 'conflict' })
  // The classified copy is fixed text, so the path in details cannot reach the page.
  assert.equal(T.errorCopy(result.error, key => key), 'conflict')
})

test('a carrier rejection is classified, never quoted', async () => {
  const carrier = {
    rpc: {
      call: async () => {
        throw new Error('transport failure for /azure-gateway-entra/configure: HTTP 401 at C:\\Users\\me\\.dsh')
      },
    },
  }
  const call = T.makeCall(carrier, true)
  const result = await call('read', {})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'transport')
  assert.equal(result.error.message, '')
})

test('an aborted call reports aborted rather than a transport failure', async () => {
  const controller = new AbortController()
  const carrier = {
    rpc: {
      call: async () => {
        controller.abort()
        throw new Error('aborted')
      },
    },
  }
  const call = T.makeCall(carrier, true)
  const result = await call('read', {}, controller.signal)
  assert.equal(result.error.code, 'aborted')
})

test('a malformed envelope becomes a protocol failure', async () => {
  const call = T.makeCall({ rpc: { call: async () => 'nope' } }, true)
  const result = await call('read', {})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'protocol')
})

test('a missing carrier is reported as unavailable, not thrown', async () => {
  for (const carrier of [undefined, null, {}, { rpc: {} }]) {
    const result = await T.makeCall(carrier, true)('read', {})
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'unavailable')
  }
})

test('unknown error codes and their messages cannot disclose paths or secrets', () => {
  const t = key => key
  assert.equal(T.errorCopy({ code: 'C:/private', message: 'Bearer token' }, t), 'unknownNoCode')
  assert.equal(T.errorCopy({ code: 'constructor' }, t), 'unknownNoCode')
  assert.equal(T.errorCopy(null, t), 'unknownNoCode')
})

test('the snapshot draft drops derived fields and keeps the stable ids', () => {
  const value = {
    revision: 7,
    connections: [
      {
        id: 'work',
        name: 'Work gateway',
        enabled: true,
        tenantId: '11111111-1111-1111-1111-111111111111',
        clientId: '22222222-2222-2222-2222-222222222222',
        expectedUsername: 'me@example.com',
        endpoint: 'https://gw.ai.gateway.azure.com/route/models/openai/v1',
        redirectHost: '127.0.0.1',
        redirectPort: 1234,
        redirectPath: '/callback',
        models: [
          {
            id: 'gpt-6.2-sol',
            name: 'GPT 6.2',
            alias: 'sol',
            apiStyle: 'responses',
            toolSupport: 'supported',
            reasoningEfforts: ['low', 'medium'],
            defaultReasoningEffort: 'medium',
            temperatureSupport: true,
            stopSupport: true,
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        ],
      },
    ],
    accounts: { work: { configured: true, signedIn: true, username: 'me@example.com' } },
  }
  const draft = T.draftFromValue(value)
  assert.equal(draft.revision, '7')
  const connection = draft.connections[0]
  assert.equal(connection.id, 'work')
  assert.equal(connection.redirectHost, '127.0.0.1')
  assert.equal(connection.redirectPort, '1234')
  assert.equal('provider' in connection, false, 'derived provider ids never enter the draft')
  assert.equal('accounts' in draft, false)
  const model = connection.models[0]
  assert.equal(model.apiStyle, 'responses')
  assert.deepEqual(model.efforts, ['low', 'medium'])
  assert.equal(model.defaultEffort, 'medium')
  assert.equal(model.toolSupport, 'supported')
  // `stop` is preserved as declared instead of being silently dropped on read.
  assert.equal(model.stopSupport, true)
})

test('an undeclared tool capability stays explicitly unknown', () => {
  const draft = T.draftFromValue({
    revision: 'r',
    connections: [{
      id: 'a', name: 'A', tenantId: 'x', endpoint: 'y',
      models: [{ id: 'm', name: 'M' }],
    }],
  })
  assert.equal(draft.connections[0].models[0].toolSupport, '')
  const payload = T.payloadConnections(draft.connections)
  assert.equal('toolSupport' in payload[0].models[0], false, 'unknown is never emitted as a claim')
})

test('saving round-trips the stable ids, the wire alias and every declared capability', () => {
  const draft = T.draftFromValue({
    revision: 'rev-1',
    connections: [{
      id: 'work',
      name: 'Work',
      tenantId: '11111111-1111-1111-1111-111111111111',
      clientId: '22222222-2222-2222-2222-222222222222',
      endpoint: 'https://gw.ai.gateway.azure.com/route/models/openai/v1',
      models: [{
        id: 'gpt-6.2-sol',
        name: 'Sol',
        alias: 'sol-fast',
        apiStyle: 'chat-completions',
        toolSupport: 'unsupported',
        reasoningEffort: 'medium',
        temperatureSupport: true,
        stopSupport: true,
        contextWindow: 128000,
        maxOutputTokens: 16000,
      }],
    }],
  })
  const payload = T.payloadConnections(draft.connections)
  assert.equal(payload.length, 1)
  assert.deepEqual(payload[0], {
    id: 'work',
    name: 'Work',
    enabled: true,
    tenantId: '11111111-1111-1111-1111-111111111111',
    clientId: '22222222-2222-2222-2222-222222222222',
    endpoint: 'https://gw.ai.gateway.azure.com/route/models/openai/v1',
    redirectHost: 'localhost',
    redirectPort: 0,
    redirectPath: '/',
    models: [{
      id: 'gpt-6.2-sol',
      name: 'Sol',
      alias: 'sol-fast',
      apiStyle: 'chat-completions',
      toolSupport: 'unsupported',
      reasoningEfforts: ['medium'],
      defaultReasoningEffort: 'medium',
      reasoningEffort: 'medium',
      temperatureSupport: true,
      stopSupport: true,
      contextWindow: 128000,
      maxOutputTokens: 16000,
    }],
  })
  assert.deepEqual(Object.keys(T.validateDraft(draft.connections)), [], 'a valid draft reports no problem')
})

test('an alias equal to the route id is not duplicated into the payload', () => {
  const draft = T.draftFromValue({
    revision: 'r',
    connections: [{ id: 'a', name: 'A', tenantId: 't', endpoint: 'e', models: [{ id: 'm', name: 'M', alias: 'm' }] }],
  })
  assert.equal('alias' in T.payloadConnections(draft.connections)[0].models[0], false)
})

test('validation points at one field and never echoes the value', () => {
  const draft = T.draftFromValue({ revision: 'r', connections: [{ id: 'BAD ID', name: ' ', tenantId: 'nope', endpoint: 'http://evil.example/x', models: [] }] })
  const issues = T.validateDraft(draft.connections)
  const paths = Object.keys(issues)
  assert.ok(paths.some(p => p.endsWith('.c.id')))
  assert.ok(paths.some(p => p.endsWith('.c.name')))
  assert.ok(paths.some(p => p.endsWith('.c.tenantId')))
  assert.ok(paths.some(p => p.endsWith('.c.endpoint')))
  for (const key of Object.values(issues)) {
    assert.match(key, /^v[A-Z]/)
    assert.ok(!key.includes('BAD ID'), 'a message names the rule, not the value')
  }
})

test('the gateway address rule accepts the documented shapes and nothing else', () => {
  const ok = [
    'https://gw.ai.gateway.azure.com/route/models/openai/v1',
    'https://gw.ai.gateway.azure.com/route/models/openai/v1/chat/completions',
    'https://gw.ai.gateway.azure.com/route/models/openai/v1/responses',
    'https://gw.ai.gateway.azure.com/route/models/openai/v1/',
  ]
  for (const value of ok) assert.equal(T.endpointProblem(value), undefined, value)
  const bad = [
    'http://gw.ai.gateway.azure.com/route/models/openai/v1',
    'https://gw.ai.gateway.azure.com:8443/route/models/openai/v1',
    'https://user:pw@gw.ai.gateway.azure.com/route/models/openai/v1',
    'https://gw.ai.gateway.azure.com/route/models/openai/v1?x=1',
    'https://gw.ai.gateway.azure.com/route/models/openai/v1#frag',
    'https://not-a-gateway.example.com/route/models/openai/v1',
    'https://gw.ai.gateway.azure.com/route/openai/v1',
    ' https://gw.ai.gateway.azure.com/route/models/openai/v1',
    '',
  ]
  for (const value of bad) assert.notEqual(T.endpointProblem(value), undefined, value)
})

test('switching protocol keeps max and stop instead of pruning them', () => {
  // A Responses model that also declares the Responses-only effort `max`.
  const toChat = T.draftFromValue({
    revision: 'r',
    connections: [{
      id: 'a', name: 'A', tenantId: 't', endpoint: 'e',
      models: [{ id: 'm', name: 'M', apiStyle: 'responses', reasoningEfforts: ['low', 'max'], defaultReasoningEffort: 'max' }],
    }],
  })
  const chatModel = toChat.connections[0].models[0]
  assert.deepEqual(chatModel.efforts, ['low', 'max'])
  // The UI only reassigns apiStyle; `max` stays in the draft.
  chatModel.apiStyle = 'chat-completions'
  const chatIssues = Object.values(T.validateDraft(toChat.connections))
  assert.ok(chatIssues.includes('vEffortUnsupported'), 'a Responses-only effort becomes a visible problem')
  assert.deepEqual(chatModel.efforts, ['low', 'max'], 'nothing is silently removed')
  assert.deepEqual(T.payloadConnections(toChat.connections)[0].models[0].reasoningEfforts, ['low', 'max'],
    'the payload still carries the declaration rather than dropping it')

  // A Chat Completions model with `stop` enabled, switched to Responses.
  const toResponses = T.draftFromValue({
    revision: 'r',
    connections: [{
      id: 'a', name: 'A', tenantId: 't', endpoint: 'e',
      models: [{ id: 'm', name: 'M', apiStyle: 'chat-completions', stopSupport: true, reasoningEfforts: ['low'] }],
    }],
  })
  const responsesModel = toResponses.connections[0].models[0]
  assert.equal(responsesModel.stopSupport, true, 'stop survives the read')
  responsesModel.apiStyle = 'responses'
  const responsesIssues = Object.values(T.validateDraft(toResponses.connections))
  assert.ok(responsesIssues.includes('vStopResponses'), 'stop becomes a visible problem')
  assert.equal(responsesModel.stopSupport, true, 'stop is not silently switched off')
})

test('every protocol effort is offered, and leftovers stay visible', () => {
  assert.deepEqual(T.effortLabels('chat-completions'), ['none', 'low', 'medium', 'high', 'xhigh', 'minimal'])
  assert.ok(T.effortLabels('responses').includes('max'))
  assert.ok(!T.effortLabels('chat-completions').includes('max'))
  const model = { apiStyle: 'chat-completions', efforts: ['low', 'max'] }
  assert.ok(T.visibleEfforts(model).includes('max'), 'a leftover value stays on screen so it can be removed')
})

test('a duplicate connection id is refused before saving', () => {
  const draft = T.draftFromValue({
    revision: 'r',
    connections: [
      { id: 'dup', name: 'A', tenantId: 't', endpoint: 'e', models: [] },
      { id: 'dup', name: 'B', tenantId: 't', endpoint: 'e', models: [] },
    ],
  })
  const values = Object.values(T.validateDraft(draft.connections))
  assert.ok(values.includes('vDuplicateId'))
})

test('only the legacy connection may leave the client id empty', () => {
  const draft = T.draftFromValue({
    revision: 'r',
    connections: [
      { id: 'legacy', name: 'L', tenantId: '11111111-1111-1111-1111-111111111111', endpoint: 'e', models: [] },
      { id: 'other', name: 'O', tenantId: '11111111-1111-1111-1111-111111111111', endpoint: 'e', models: [] },
    ],
  })
  const issues = T.validateDraft(draft.connections)
  const keys = Object.keys(issues)
  assert.ok(!keys.some(key => issues[key] === 'vClientIdLegacy' && key.startsWith(draft.connections[0].key)))
  assert.ok(keys.some(key => key.startsWith(draft.connections[1].key) && issues[key] === 'vClientIdLegacy'))
})

test('a blank connection starts empty rather than pretending to be configured', () => {
  const connection = T.blankConnection()
  assert.equal(connection.id, '')
  assert.equal(connection.clientId, '')
  assert.equal(connection.redirectPath, '/')
  assert.equal(connection.models.length, 1)
  assert.equal(connection.models[0].toolSupport, '')
  assert.deepEqual(connection.models[0].efforts, [])
})

test('a portable document is previewed before anything is sent', () => {
  const document = JSON.stringify({ version: 1, connections: [{ id: 'work' }, { id: 'home' }] })
  const parsed = T.parsePortableDocument(document)
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.ids, ['work', 'home'])
  assert.deepEqual(parsed.duplicates, [])
  assert.equal(parsed.count, 2)
})

test('a portable document with a conflicting or repeated id is refused', () => {
  const duplicate = T.parsePortableDocument(JSON.stringify({ version: 1, connections: [{ id: 'a' }, { id: 'a' }] }))
  assert.equal(duplicate.ok, true)
  assert.deepEqual(duplicate.duplicates, ['a'])

  const wrongVersion = T.parsePortableDocument(JSON.stringify({ version: 2, connections: [] }))
  assert.equal(wrongVersion.ok, false)
  assert.equal(wrongVersion.reason, 'version')

  assert.equal(T.parsePortableDocument('not json').reason, 'invalid')
  assert.equal(T.parsePortableDocument('[]').reason, 'invalid')
  assert.equal(T.parsePortableDocument('{"version":1}').reason, 'invalid')
  assert.equal(T.parsePortableDocument('{"version":1,"connections":[{}]}').reason, 'invalid')
  assert.equal(T.parsePortableDocument('').reason, 'invalid')
  assert.equal(T.parsePortableDocument('x'.repeat(T.PORTABLE_MAX_BYTES + 1)).reason, 'tooLarge')
})

test('export tolerates the plain string and a wrapped value', () => {
  assert.equal(T.exportTextOf('{"version":1,"connections":[]}'), '{"version":1,"connections":[]}')
  assert.equal(T.exportTextOf({ document: '{"version":1}' }), '{"version":1}')
  assert.equal(T.exportTextOf({ json: '{"version":1}' }), '{"version":1}')
  assert.equal(T.exportTextOf({}), undefined)
  assert.equal(T.exportTextOf(null), undefined)
})

test('both dictionaries cover the same keys, so no locale can fall through', () => {
  const en = Object.keys(T.STRINGS.en).sort()
  const zh = Object.keys(T.STRINGS.zh).sort()
  assert.deepEqual(zh, en)
  for (const key of en) {
    assert.equal(typeof T.STRINGS.en[key], 'string', 'en.' + key)
    assert.equal(typeof T.STRINGS.zh[key], 'string', 'zh.' + key)
    assert.ok(T.STRINGS.en[key].length > 0, 'en.' + key)
    assert.ok(T.STRINGS.zh[key].length > 0, 'zh.' + key)
  }
})

test('the placeholder keys the panel formats with are present', () => {
  const used = new Set()
  for (const dict of [T.STRINGS.en, T.STRINGS.zh]) {
    for (const value of Object.values(dict)) {
      for (const match of value.matchAll(/\{(\w+)\}/g)) used.add(match[1])
    }
  }
  for (const name of ['count', 'ids', 'name', 'user', 'effort', 'protocol', 'version']) {
    assert.ok(used.has(name), 'a dictionary formats {' + name + '}')
  }
})

test('the local dictionary never renders a raw key', () => {
  for (const key of Object.keys(T.STRINGS.en)) {
    assert.notEqual(T.localTranslate(key), key, key)
  }
  assert.equal(T.localTranslate('missing-key', { a: 1 }), 'missing-key')
})

/**
 * The mandatory disclosure strings are the ones a reader must see without
 * scrolling a table, so they are checked by name rather than by position.
 */
test('the security and capability disclosures are present in both languages', () => {
  for (const dict of [T.STRINGS.en, T.STRINGS.zh]) {
    assert.match(dict.capabilityHint, /declar|声明/)
    assert.match(dict.toolHint, /unknown|未知/)
    assert.match(dict.securityHint, /desktop|桌面/)
    assert.match(dict.securityHint, /memory|内存/)
    assert.match(dict.exportHint, /private|私有/)
    assert.match(dict.perDeviceNote, /device|设备/)
    assert.match(dict.desktopOnly, /desktop|桌面/)
  }
})

test('client.js performs no raw fetch and stores nothing in the browser', () => {
  assert.equal(/[^.\w]fetch\s*\(/.test(source), false, 'no raw fetch call')
  assert.equal(/localStorage|sessionStorage|indexedDB/.test(source), false, 'nothing is persisted in the browser')
  assert.equal(/document\.cookie/.test(source), false, 'no cookie access')
  assert.equal(/XMLHttpRequest/.test(source), false, 'no alternate transport')
  assert.equal(/new\s+WebSocket/.test(source), false, 'no socket of its own')
  assert.equal(/EventSource/.test(source), false, 'no event stream of its own')
})

test('the panel only renders its own subtree and inherits the host theme', () => {
  assert.equal(/document\.body\.(append|appendChild|prepend)/.test(source), false)
  assert.equal(/createPortal/.test(source), false)
  assert.equal(/ReactDOM|\brender\s*\(/.test(source), false)
  // Every colour comes from a host alias token; no literal palette value sneaks in.
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(T.CSS), false)
  assert.equal(/rgba?\(/.test(T.CSS), false)
  assert.ok(T.CSS.includes('var(--dsw-alias-brand-primary)'))
  assert.ok(T.CSS.includes('var(--dsw-alias-label-primary)'))
})

test('the stylesheet carries the focus, narrow-layout and reduced-width rules', () => {
  assert.ok(T.CSS.includes(':focus-visible'), 'keyboard focus is visible')
  assert.ok(T.CSS.includes('@media (max-width:560px)'), 'the panel narrows with the page')
  assert.ok(T.CSS.includes('overflow-wrap:anywhere'), 'long ids and addresses cannot break the layout')
})

test('the locale contract used is register(ns, dicts) plus bind(ns)', () => {
  const registered = []
  const bound = []
  const disposers = []
  const locale = {
    register(ns, dicts) {
      registered.push({ ns, dicts })
      const dispose = () => {}
      disposers.push(dispose)
      return dispose
    },
    bind(ns) {
      bound.push(ns)
      return (key, params) => 'bound:' + key
    },
  }
  const effects = []
  const ctx = { get: () => undefined, effect: (callback) => { effects.push(callback); return () => {} } }
  const t = plugin.__test.bindTranslator(ctx, locale)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].ns, 'azure-gateway-entra')
  assert.deepEqual(Object.keys(registered[0].dicts).sort(), ['en', 'zh'])
  assert.deepEqual(bound, ['azure-gateway-entra'])
  assert.equal(t('title'), 'bound:title')
  // The disposer is owned by an effect, so unloading the plugin removes the dictionary.
  assert.equal(effects.length, 1)
  assert.equal(effects[0](), disposers[0])
})

test('a missing or refusing locale service degrades to the built-in dictionary', () => {
  const refuse = { register() { throw new Error('already registered') }, bind() { return () => 'nope' } }
  const ctx = { get: () => undefined, effect: () => () => {} }
  const first = plugin.__test.bindTranslator(ctx, undefined)
  assert.equal(typeof first, 'function')
  assert.notEqual(first('title'), 'title')
  const second = plugin.__test.bindTranslator(ctx, refuse)
  assert.equal(typeof second, 'function')
  assert.notEqual(second('title'), 'title')
})
