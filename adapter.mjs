/**
 * Multi-connection Azure AI Gateway adapter.
 *
 * One named connection owns one provider route, one Entra client, one in-memory
 * grant and one request lifetime. Only explicitly opted-in connections may use
 * a local protected refresh store. Disabled connections are never registered, so
 * a retired route cannot be reached through the model selector. The host's
 * trust decision arrives as an injected `authorize` callback: this module never
 * reads process state, never assumes a loopback host, and never falls back to
 * allowing a request when the callback is absent or returns anything but true.
 *
 * Design rules:
 * - No harness package imports live here: `LlmAdapter`, `LlmError` and the
 *   connector registration arrive as injected dependencies, so this module
 *   loads under `node --test` without the DSH installation.
 * - Every model request runs the same bracketed order — route, cancellation,
 *   host authorization, prompt-provenance check, capability preflight —
 *   *before* the token call, so a refused request performs no credential work
 *   at all.
 * - A grant belongs to one local Desktop owner. DSH records `principal` on a
 *   prompt source only when the caller is *not* the owner, so a request whose
 *   projected history carries any foreign principal is refused here rather
 *   than sent with this user's Entra token. Shared and remote modes are
 *   rejected by host admission as well; this check is the adapter's own
 *   fail-closed backstop, and it never upgrades the host's decision.
 * - A configuration re-apply retires replaced connections: their in-memory grant
 *   is dropped without deleting a remembered sign-in, their requests are cancelled, and the old route
 *   object refuses any later dispatch. An obsolete adapter generation therefore
 *   cannot reuse a retired grant.
 * - Nothing here selects or changes a default model.
 *
 * @module azure-gateway-entra/adapter
 */

import { modelEndpoint } from './connections.mjs'
import { createEntraClient } from './auth.mjs'
import { createSession } from './session.mjs'
import { assertChatCompletionsCapabilities, ChatCompletionsStreamError, streamChatCompletions } from './stream.mjs'
import { assertResponsesCapabilities, streamResponses } from './responses.mjs'

/** Effort ids this adapter can label; unknown ids fall back to a readable form. */
const EFFORT_NAMES = Object.freeze({
  minimal: 'Minimal', none: 'None', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max',
})

const API_STYLES = Object.freeze(['chat-completions', 'responses'])

/**
 * Build an adapter runtime without touching a Cordis context.
 *
 * @param {object} deps - injected dependencies; see {@link mountGateway}.
 * @returns {object} runtime with `adapter`, `providers`, `sessions`, `describe`, `apply`, `dispose`.
 * @throws {Error} when a required dependency is missing or malformed.
 */
export function makeGatewayAdapter(deps) {
  const resolved = resolveDeps(deps)
  const routes = new Map()
  const sessions = new Map()
  const adapter = new resolved.LlmAdapter()
  let disposed = false
  let lastApply = undefined

  /** Build one connection runtime: client, isolated session and request lifetime. */
  function createRoute(connection) {
    const client = connection.clientId ? resolved.createEntraClient({
      tenantId: connection.tenantId, clientId: connection.clientId,
      redirectHost: connection.redirectHost, redirectPort: connection.redirectPort, redirectPath: connection.redirectPath,
    }) : undefined
    const secretStore = client && connection.rememberLogin === true
      ? resolved.createSecretStore?.({ connection, enabled: true }) : undefined
    const session = resolved.createSession({
      client, tenantId: connection.tenantId, expectedUsername: connection.expectedUsername,
      ...(secretStore === undefined ? {} : { secretStore }),
    })
    return {
      connection,
      signature: signatureOf(connection),
      models: new Map(connection.models.map(model => [model.id, model])),
      session,
      lifetime: new AbortController(),
      retired: false,
    }
  }

  /** Retire one connection runtime: refuse new dispatch and clear memory only. */
  function retire(route) {
    if (route.retired) return
    route.retired = true
    try { route.lifetime.abort() } catch { /* already aborted */ }
    try {
      if (typeof route.session.dispose === 'function') route.session.dispose()
      else if (route.connection.rememberLogin !== true) route.session.signOut() // Older in-memory test doubles.
    } catch { /* retirement cannot be vetoed */ }
  }

  /** Resolve the live route for one provider, refusing retired or unknown routes. */
  function routeFor(provider) {
    const route = routes.get(provider)
    if (route === undefined || route.retired) return undefined
    return route
  }

  const runtime = {
    adapter,
    sessions,
    get providers() { return [...routes.keys()] },
    /** Dispatch a native model while using only the referenced connection's account and URL. */
    streamBound(connectionId, model, options) {
      const route = [...routes.values()].find(item => item.connection.id === connectionId && !item.retired)
      if (!route) return failing(reject('INVALID_CONFIG', 'The selected Azure AI Gateway is no longer available.'))
      return dispatch(route, model, options)
    },
    describe(provider) {
      const route = routes.get(provider)
      if (route === undefined) return undefined
      return {
        provider,
        connection: { id: route.connection.id, name: route.connection.name, enabled: route.connection.enabled },
        retired: route.retired,
        account: accountOf(route),
        models: [...route.models.values()].map(model => ({
          id: model.id, alias: model.alias, name: model.name, apiStyle: model.apiStyle,
          reasoningEfforts: effortsOf(model), defaultReasoningEffort: defaultEffortOf(model),
          toolSupport: model.toolSupport, temperatureSupport: model.temperatureSupport, stopSupport: model.stopSupport,
        })),
      }
    },
    /**
     * Replace the connection set. Unchanged connections keep their grant; every
     * changed or removed connection is retired before the new set becomes live.
     *
     * @param {readonly object[]} connections - `normalizeConnections()` output.
     * @returns {{ providers: string[], added: string[], replaced: string[], removed: string[] }}
     */
    apply(connections) {
      if (disposed) throw new Error('The Azure AI Gateway adapter has been disposed and cannot be reconfigured.')
      const next = planRoutes(connections)
      const previous = routes
      const installed = new Map()
      const added = []
      const replaced = []
      const removed = []
      for (const [provider, connection] of next) {
        const existing = previous.get(provider)
        if (existing !== undefined && !existing.retired && existing.signature === signatureOf(connection)) {
          // Display-only changes (a connection or model name) follow the
          // configuration without retiring a grant: the signature covers every
          // field the request path actually reads.
          existing.connection = connection
          existing.models = new Map(connection.models.map(model => [model.id, model]))
          installed.set(provider, existing)
          continue
        }
        if (existing !== undefined) replaced.push(provider)
        else added.push(provider)
        installed.set(provider, createRoute(connection))
      }
      for (const [provider, route] of previous) {
        if (!installed.has(provider)) {
          removed.push(provider)
          retire(route)
        } else if (installed.get(provider) !== route) {
          retire(route)
        }
      }
      routes.clear()
      for (const [provider, route] of installed) routes.set(provider, route)
      sessions.clear()
      for (const [provider, route] of routes) sessions.set(provider, accountSession(provider, route))
      lastApply = { providers: [...routes.keys()], added, replaced, removed }
      return { ...lastApply, providers: [...routes.keys()] }
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const route of routes.values()) retire(route)
      routes.clear()
      sessions.clear()
    },
    /** Diagnostics only: which providers the last `apply()` produced. */
    get lastApply() { return lastApply === undefined ? undefined : { ...lastApply } },
  }

  /** Per-connection account surface for UI wiring; every call closes over its route. */
  function accountSession(provider, route) {
    const snapshot = () => accountOf(route)
    return {
      provider,
      connection: { id: route.connection.id, name: route.connection.name, enabled: route.connection.enabled },
      account: snapshot,
      snapshot,
      signIn: args => guardedManagement(provider, route, 'sign-in', () => route.session.signIn(args)),
      signOut: () => guardedManagement(provider, route, 'sign-out', async () => {
        cancelRequests(route)
        await route.session.signOut()
      }),
      cancelRequests: () => cancelRequests(route),
      get retired() { return route.retired },
    }
  }

  /**
   * Guard one account operation.
   *
   * The retirement check runs on both sides of the awaited host call: a
   * management request that started before a re-apply must not open a browser
   * page or refresh a token for a connection that no longer exists.
   */
  async function guardedManagement(provider, route, operation, action) {
    if (resolved.authorizeManagement === undefined) {
      throw new Error('This Azure AI Gateway build does not expose account management.')
    }
    if (route.retired || disposed) throw retiredRouteError()
    let allowed = false
    try { allowed = await resolved.authorizeManagement({ kind: 'management', provider, operation }) } catch { allowed = false }
    if (route.retired || disposed) throw retiredRouteError()
    if (allowed !== true) throw new Error('Microsoft Entra account management is not available for this request.')
    return action()
  }

  /** A connection retired by reconfiguration can no longer act on its grant. */
  function retiredRouteError() {
    return new Error('This Azure AI Gateway connection was reconfigured; reload the plugin page before signing in again.')
  }

  /**
   * Report whether any projected message carries a non-owner caller identity.
   *
   * `principalOf()` records a principal only for a caller that is not the
   * owner, so the presence of the field is itself the signal. Anything
   * unexpected (a non-object source, a nested array) is treated as foreign:
   * this check may only ever be too strict.
   */
  function hasForeignPrincipal(messages) {
    if (!Array.isArray(messages)) return false
    for (const message of messages) {
      if (message === null || typeof message !== 'object') continue
      const source = message.source
      if (source === null || typeof source !== 'object') continue
      if (source.principal !== undefined) return true
    }
    return false
  }

  /** Cancel in-flight model requests for one connection and arm a fresh lifetime. */
  function cancelRequests(route) {
    const previous = route.lifetime
    route.lifetime = new AbortController()
    try { previous.abort() } catch { /* already aborted */ }
  }

  /** Fail one request with the adapter's fixed, provider-neutral envelope. */
  function reject(code, message) {
    return new resolved.LlmError(message, code)
  }

  /** An async iterable that throws on its first iteration, for a sync refusal. */
  async function* failing(error) {
    throw error
  }

  /** Wrap a transport failure so upstream detail never reaches the user surface. */
  function asFailure(error, signal) {
    if (signal?.aborted === true) return reject('ABORTED', 'Azure AI Gateway request cancelled.')
    if (error instanceof ChatCompletionsStreamError) return resolved.LlmError.fromFailure(error.failure)
    return error
  }

  adapter.providerInfo = provider => ({ id: provider, name: providerName(routes.get(provider)) })
  adapter.providerRetryPolicy = () => resolved.retry
  adapter.listModels = async provider => {
    const route = routeFor(provider)
    if (route === undefined) return []
    return [...route.models.values()].map(model => catalogueEntry(provider, model))
  }
  adapter.resolveModel = async (provider, id) => {
    const route = routeFor(provider)
    const model = route?.models.get(id)
    if (route === undefined || model === undefined) {
      throw reject('UNKNOWN_MODEL', unknownModelMessage(routes.get(provider)))
    }
    return {
      ...catalogueEntry(provider, model),
      ...(model.contextWindow > 0 ? { context: { contextWindow: model.contextWindow } } : {}),
      ...(model.maxOutputTokens > 0 ? { defaultMaxTokens: model.maxOutputTokens } : {}),
      ...reasoningInfo(model),
    }
  }
  adapter.stream = options => {
    const route = routeFor(options?.provider)
    const model = route?.models.get(options?.model)
    if (route === undefined || model === undefined) {
      return failing(reject('UNKNOWN_MODEL', unknownModelMessage(routes.get(options?.provider))))
    }
    return dispatch(route, model, options)
  }
  /**
   * Pin one route generation across preparation and dispatch.
   *
   * The base implementation forwards to `this.stream()`, which re-resolves the
   * route at dispatch time. A re-applied configuration could then pair the
   * resolved capabilities of one generation with the endpoint of another, so
   * the generation is captured here and a retired one refuses to dispatch.
   */
  adapter.prepareCall = async (provider, id) => {
    const route = routeFor(provider)
    const model = route?.models.get(id)
    if (route === undefined || model === undefined) {
      throw reject('UNKNOWN_MODEL', unknownModelMessage(routes.get(provider)))
    }
    const info = await adapter.resolveModel(provider, id)
    return {
      model: info,
      stream: options => {
        if (route.retired || disposed || routes.get(provider) !== route) {
          return failing(reject('ABORTED', 'This Azure AI Gateway connection was reconfigured; retry the request.'))
        }
        return dispatch(route, model, options)
      },
    }
  }

  /** One model request through one captured route generation. */
  async function* dispatch(route, model, options) {
    const provider = options?.provider
    if (disposed || route.retired) throw reject('ABORTED', 'Azure AI Gateway request cancelled.')
    if (options.signal?.aborted === true) throw reject('ABORTED', 'Azure AI Gateway request cancelled.')

    // 1. Host authorization: no credential work happens for a refused request.
    let allowed = false
    try {
      allowed = await resolved.authorize({
        kind: 'inference', provider, connectionId: route.connection.id,
        modelId: model.id, alias: model.alias, apiStyle: model.apiStyle, sessionId: options.sessionId,
      })
    } catch {
      allowed = false
    }
    if (allowed !== true) {
      throw reject('AUTH', 'This DSH host does not permit Azure AI Gateway model requests.')
    }

    // 2. Single-owner provenance: another caller's prompt must never be sent
    //    under this user's Entra grant.
    if (hasForeignPrincipal(options.messages)) {
      throw reject('AUTH', 'This Azure AI Gateway grant belongs to one local user; the request carries another caller\'s prompt.')
    }

    // 3. Capability preflight, still before any token refresh.
    const capability = capabilityOf(model)
    try {
      if (model.apiStyle === 'responses') resolved.assertResponses(options, capability)
      else resolved.assertChatCompletions(options, capability)
    } catch (error) {
      throw asFailure(error, options.signal)
    }
    if (route.retired || disposed) throw reject('ABORTED', 'Azure AI Gateway request cancelled.')

    // 4. Credential, scoped to this connection's lifetime.
    const lifetime = route.lifetime.signal
    const signal = options.signal === undefined ? lifetime : AbortSignal.any([options.signal, lifetime])
    let accessToken
    try {
      accessToken = await route.session.token(signal)
    } catch {
      if (signal.aborted) throw reject('ABORTED', 'Azure AI Gateway request cancelled.')
      throw reject('AUTH', 'Could not refresh Microsoft Entra sign-in. Check connectivity or sign in again from the plugin page.')
    }
    if (!accessToken) {
      throw reject('MISSING_CREDENTIAL', route.connection.clientId
        ? 'Sign in with Microsoft Entra ID for this Azure AI Gateway connection.'
        : 'Set the Entra application client ID for this Azure AI Gateway connection, then sign in.')
    }

    // 5. Transport. The DSH model id stays untouched; only the wire model changes.
    //    A Responses route also scopes replay to this deployment *and* this
    //    signed-in account, so a grant handed to a different account can never
    //    replay another account's encrypted reasoning. The transport hashes the
    //    scope; the raw identifiers stay local and never reach diagnostics.
    const replayScope = model.apiStyle === 'responses' ? replayScopeOf(route) : undefined
    const request = {
      endpoint: modelEndpoint(route.connection, model),
      accessToken,
      options,
      wireModel: model.alias,
      modelCapabilities: capability,
      attributionHeaders: resolved.attributionHeaders(),
      fetchImpl: resolved.fetchImpl,
      signal,
      ...(replayScope === undefined ? {} : { replayScope }),
    }
    try {
      if (model.apiStyle === 'responses') yield* resolved.streamResponses(request)
      else yield* resolved.streamChatCompletions(request)
    } catch (error) {
      throw asFailure(error, signal)
    }
  }

  runtime.apply(resolved.connections)
  return runtime
}

/**
 * Mount the adapter on a DSH context: register the enabled routes, tolerate a
 * later empty topology, and clean up every grant on disposal.
 *
 * Account connector registration is optional and excluded from production
 * builds: the stock Desktop account surface is one package/one account, while
 * this plugin owns several. When `registerConnector` is supplied, management
 * calls additionally require `authorizeManagement`.
 *
 * @param {object} params - `ctx` plus every dependency of {@link makeGatewayAdapter}.
 * @returns {object} the adapter runtime, with `apply()` also re-syncing routes.
 */
export function mountGateway(params) {
  if (params === null || typeof params !== 'object' || params.ctx === undefined) {
    throw new Error('mountGateway requires a DSH plugin context.')
  }
  const { ctx, registerConnector, connectorContext, packageName, authorizeManagement, ...deps } = params
  const runtime = makeGatewayAdapter({ ...deps, registerConnector, authorizeManagement })
  if (ctx.llm === undefined || typeof ctx.llm.registerAdapter !== 'function') {
    throw new Error('mountGateway requires the DSH llm service.')
  }
  let registration
  const sync = providers => {
    // DSH refuses an empty initial registration; an empty *replacement* is legal.
    if (registration === undefined) {
      if (providers.length === 0) return
      registration = ctx.llm.registerAdapter(providers, runtime.adapter)
      return
    }
    registration.replace(providers)
  }
  sync(runtime.providers)

  const apply = runtime.apply
  runtime.apply = connections => {
    const result = apply(connections)
    sync(result.providers)
    return result
  }

  if (registerConnector !== undefined) {
    if (authorizeManagement === undefined) {
      throw new Error('Registering the account connector without a management authorization check would expose sign-in.')
    }
    if (packageName === undefined || connectorContext === undefined) {
      throw new Error('Account connector registration requires packageName and connectorContext.')
    }
    const disposeConnectors = []
    for (const [provider, state] of runtime.sessions) {
      disposeConnectors.push(registerConnector(connectorContext, {
        packageName, key: provider,
        signIn: args => state.signIn(args),
        signOut: () => state.signOut(),
        snapshot: () => state.account(),
      }))
    }
    const disposeRuntime = runtime.dispose
    let released = false
    runtime.dispose = () => {
      if (released) return
      released = true
      for (const dispose of disposeConnectors) {
        try { dispose() } catch { /* a connector disposer cannot veto cleanup */ }
      }
      disposeRuntime()
    }
  }

  ctx.effect(() => () => runtime.dispose())
  return runtime
}

/** Validate and normalize every injected dependency once. */
function resolveDeps(deps) {
  if (deps === null || typeof deps !== 'object') throw new Error('The Azure AI Gateway adapter requires an options object.')
  requireFunction(deps.LlmAdapter, 'LlmAdapter')
  requireFunction(deps.LlmError, 'LlmError')
  requireFunction(deps.authorize, 'authorize')
  if (typeof deps.LlmError.fromFailure !== 'function') {
    throw new Error('The injected LlmError must provide the static fromFailure().')
  }
  if (deps.authorizeManagement !== undefined) requireFunction(deps.authorizeManagement, 'authorizeManagement')
  if (deps.registerConnector !== undefined) requireFunction(deps.registerConnector, 'registerConnector')
  if (deps.createSecretStore !== undefined) requireFunction(deps.createSecretStore, 'createSecretStore')
  return Object.freeze({
    LlmAdapter: deps.LlmAdapter,
    LlmError: deps.LlmError,
    authorize: deps.authorize,
    authorizeManagement: deps.authorizeManagement,
    createEntraClient: deps.createEntraClient ?? createEntraClient,
    createSession: deps.createSession ?? createSession,
    createSecretStore: deps.createSecretStore,
    streamChatCompletions: deps.transports?.chatCompletions ?? streamChatCompletions,
    streamResponses: deps.transports?.responses ?? streamResponses,
    assertChatCompletions: deps.assertCapabilities?.chatCompletions ?? assertChatCompletionsCapabilities,
    assertResponses: deps.assertCapabilities?.responses ?? assertResponsesCapabilities,
    attributionHeaders: deps.attributionHeaders ?? (() => ({})),
    fetchImpl: deps.fetchImpl,
    retry: deps.retry,
    connections: deps.connections ?? [],
  })
}

function requireFunction(value, name) {
  if (typeof value !== 'function') throw new Error('The Azure AI Gateway adapter requires ' + name + '.')
}

/**
 * Validate one normalized connection list and map it to provider → connection.
 * Only enabled connections become routes, in configuration order.
 */
function planRoutes(connections) {
  if (!Array.isArray(connections)) throw new Error('Gateway connections must be an array.')
  const next = new Map()
  for (const connection of connections) {
    if (connection === null || typeof connection !== 'object') throw new Error('Each gateway connection must be an object.')
    if (typeof connection.provider !== 'string' || connection.provider.length === 0) {
      throw new Error('Each gateway connection needs a provider route id.')
    }
    if (!Array.isArray(connection.models)) throw new Error('Gateway connection "' + connection.provider + '" needs a model list.')
    for (const model of connection.models) {
      if (model === null || typeof model !== 'object' || typeof model.id !== 'string' || model.id.length === 0) {
        throw new Error('Each gateway model needs a non-empty id.')
      }
      if (!API_STYLES.includes(model.apiStyle)) {
        throw new Error('Gateway model "' + model.id + '" declares an unsupported apiStyle.')
      }
      if (typeof model.alias !== 'string' || model.alias.length === 0) {
        throw new Error('Gateway model "' + model.id + '" needs a wire alias.')
      }
    }
    if (next.has(connection.provider)) {
      throw new Error('Two gateway connections declare the same provider route "' + connection.provider + '".')
    }
    if (connection.enabled === false) continue
    next.set(connection.provider, connection)
  }
  return next
}

/** Stable identity of one connection's runtime-relevant fields. */
function signatureOf(connection) {
  return JSON.stringify([
    connection.provider, connection.tenantId, connection.clientId, connection.expectedUsername ?? null, connection.rememberLogin === true,
    connection.endpoint, connection.redirectHost, connection.redirectPort, connection.redirectPath,
    connection.models.map(model => [
      model.id, model.alias, model.apiStyle, model.toolSupport ?? null,
      model.reasoningEfforts ?? [], model.defaultReasoningEffort ?? null, model.reasoningEffort ?? null,
      model.temperatureSupport === true, model.stopSupport === true, model.contextWindow, model.maxOutputTokens,
    ]),
  ])
}

/** Declared selectable efforts, keeping the legacy single value working. */
function effortsOf(model) {
  const declared = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : []
  if (declared.length > 0) return [...declared]
  return model.reasoningEffort === undefined ? [] : [model.reasoningEffort]
}

/** Declared default effort, or undefined to preserve the provider's own default. */
function defaultEffortOf(model) {
  return model.defaultReasoningEffort ?? model.reasoningEffort
}

/** DSH reasoning metadata, present only when the route declares efforts. */
function reasoningInfo(model) {
  const efforts = effortsOf(model)
  if (efforts.length === 0) return {}
  const configuredDefault = defaultEffortOf(model)
  return {
    reasoning: {
      efforts: efforts.map(id => ({ id, name: EFFORT_NAMES[id] ?? id })),
      ...(configuredDefault === undefined ? {} : { defaultEffort: configuredDefault }),
    },
  }
}

/** Configured route controls handed to a transport. */
function capabilityOf(model) {
  return {
    apiStyle: model.apiStyle,
    toolSupport: model.toolSupport,
    reasoningEfforts: effortsOf(model),
    ...(defaultEffortOf(model) === undefined ? {} : { defaultReasoningEffort: defaultEffortOf(model) }),
    ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
    temperatureSupport: model.temperatureSupport === true,
    stopSupport: model.stopSupport === true,
  }
}

/** Catalogue entry for the model selector. */
function catalogueEntry(provider, model) {
  return {
    provider, id: model.id, name: model.name, inputModalities: ['text'],
    ...(model.toolSupport === 'unsupported'
      ? { description: model.apiStyle === 'responses'
        ? 'Tool calls are not supported on this Responses route.'
        : 'Tool calls are not supported on this Chat Completions route.' }
      : {}),
  }
}

function providerName(route) {
  return route === undefined ? 'Azure AI Gateway · Entra ID' : route.connection.name
}

function accountOf(route) {
  const snapshot = route.session.snapshot()
  return { configured: snapshot.configured === true, signedIn: snapshot.signedIn === true, username: snapshot.username,
    ...(route.connection.rememberLogin === true ? {
      rememberLoginStatus: snapshot.rememberSupported === false ? 'unavailable' : snapshot.restoring === true ? 'checking'
        : snapshot.remembered === true ? 'stored' : 'not-stored',
    } : {}),
  }
}

/**
 * Opaque replay scope for one Responses route: the credential configuration
 * plus the account that is signed in now.
 *
 * Returns undefined when no account is signed in, which makes the transport
 * save and replay nothing. The value is only ever hashed by the transport, so
 * neither account nor tenant identifiers leave this process.
 */
function replayScopeOf(route) {
  const snapshot = route.session.snapshot()
  if (snapshot?.signedIn !== true) return undefined
  const endpoint = route.connection.endpoint
  const identity = String(snapshot.username ?? snapshot.objectId ?? '')
  if (identity.length === 0) return undefined
  return JSON.stringify([endpoint, route.connection.tenantId, route.connection.clientId, identity])
}

function unknownModelMessage(route) {
  if (route === undefined) return 'This Azure AI Gateway connection is not configured or is disabled.'
  if (route.retired) return 'This Azure AI Gateway connection was reconfigured; reload the model selector.'
  return 'This Azure AI Gateway model alias is not configured for the selected connection.'
}
