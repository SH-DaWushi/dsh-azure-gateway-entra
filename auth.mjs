/**
 * Entra ID native public-client sign-in for the Azure AI Gateway.
 *
 * Authorization Code + PKCE (S256) against https://login.microsoftonline.com/<tenant>/oauth2/v2.0,
 * with a loopback redirect on http://localhost or http://127.0.0.1 and a dynamic port.
 * No client secret, no device code, no AZ CLI, no file writes, no logging.
 *
 * createEntraClient({ tenantId, clientId, ... })
 *   signIn(session)           -> payload
 *   refresh(payload, signal?) -> payload
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"

export const GATEWAY_SCOPE = "https://ai.gateway.azure.com/Data.All"
export const DEFAULT_SCOPES = Object.freeze([GATEWAY_SCOPE, "openid", "profile", "offline_access"])
export const DEFAULT_REDIRECT_PATH = "/callback"

const AUTHORITY = "https://login.microsoftonline.com"
const AUTHORIZE_PATH = "/oauth2/v2.0/authorize"
const TOKEN_PATH = "/oauth2/v2.0/token"
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1"]
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"])
const DEFAULT_TIMEOUT_MS = 300000
const MAX_TIMEOUT_MS = 3600000
const DEFAULT_NETWORK_TIMEOUT_MS = 30000
const MIN_NETWORK_TIMEOUT_MS = 1000
const MAX_NETWORK_TIMEOUT_MS = 300000
const MAX_REDIRECT_PATH_LENGTH = 128
const DEFAULT_LIFETIME_SECONDS = 3600
const MAX_LIFETIME_SECONDS = 604800
const REAUTH_PROVIDER_CODES = new Set(["invalid_grant", "interaction_required", "login_required", "consent_required"])
const SAFE_PROVIDER_CODES = new Set([...REAUTH_PROVIDER_CODES, "access_denied", "invalid_request", "invalid_client", "unauthorized_client", "invalid_scope", "unsupported_response_type", "unsupported_grant_type", "server_error", "temporarily_unavailable", "account_selection_required"])
const RESERVED_AUTHORIZE_PARAMS = new Set([
  "client_id", "response_type", "redirect_uri", "response_mode", "scope",
  "state", "code_challenge", "code_challenge_method", "client_secret", "client_assertion", "client_assertion_type", "request", "request_uri", "code"
])

/** Shaped, secret-free auth failure. */
export class EntraAuthError extends Error {
  constructor(code, message, details) {
    super(message)
    const extra = details === undefined ? {} : details
    this.name = "EntraAuthError"
    this.code = code
    if (extra.operation !== undefined) this.operation = extra.operation
    if (extra.providerCode !== undefined) this.providerCode = extra.providerCode
    if (extra.providerTraceId !== undefined) this.providerTraceId = extra.providerTraceId
    if (extra.reauthRequired !== undefined) this.reauthRequired = extra.reauthRequired
  }

  toJSON() {
    const out = { name: this.name, code: this.code, message: this.message }
    if (this.operation !== undefined) out.operation = this.operation
    if (this.providerCode !== undefined) out.providerCode = this.providerCode
    if (this.providerTraceId !== undefined) out.providerTraceId = this.providerTraceId
    if (this.reauthRequired !== undefined) out.reauthRequired = this.reauthRequired
    return out
  }
}

function authError(code, message, details) {
  return new EntraAuthError(code, message, details)
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isAbortError(error) {
  return Boolean(error) && (error.name === "AbortError" || error.code === "ABORT_ERR")
}

function parseJson(text) {
  if (typeof text !== "string" || text === "") return undefined
  try {
    const value = JSON.parse(text)
    return isPlainObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

function parseScope(value) {
  if (typeof value !== "string") return undefined
  const parts = value.split(" ").map((part) => part.trim()).filter((part) => part !== "")
  return parts.length > 0 ? parts : undefined
}

function normalizeExpiresIn(value) {
  const numeric = typeof value === "number"
    ? value
    : (typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN)
  if (!Number.isFinite(numeric) || numeric <= 0 || numeric > MAX_LIFETIME_SECONDS) return DEFAULT_LIFETIME_SECONDS
  return Math.floor(numeric)
}

function extractTraceId(description) {
  if (typeof description !== "string") return undefined
  const match = /\bAADSTS[0-9]{4,10}\b/.exec(description)
  return match === null ? undefined : match[0]
}

function decodeJwtClaims(token) {
  if (typeof token !== "string") return undefined
  const parts = token.split(".")
  if (parts.length !== 3) return undefined
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    return isPlainObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function firstString() {
  for (let index = 0; index < arguments.length; index += 1) {
    const value = arguments[index]
    if (typeof value === "string" && value !== "") return value
  }
  return undefined
}

/**
 * Identity comes from the access token when it is a JWT, and otherwise from the
 * ID token, so an opaque gateway token still yields dependable tenant/account facts.
 */
function readIdentity(accessToken, idToken) {
  let claims = decodeJwtClaims(accessToken)
  if (claims === undefined) claims = decodeJwtClaims(idToken)
  if (claims === undefined) return undefined
  const identity = {}
  if (typeof claims.oid === "string" && claims.oid !== "") identity.objectId = claims.oid
  if (typeof claims.tid === "string" && claims.tid !== "") identity.tenantId = claims.tid
  const username = firstString(claims.upn, claims.preferred_username, claims.unique_name, claims.email)
  if (username !== undefined) identity.username = username
  if (typeof claims.name === "string" && claims.name !== "") identity.displayName = claims.name
  return Object.keys(identity).length > 0 ? identity : undefined
}

function base64url(buffer) {
  return Buffer.from(buffer).toString("base64url")
}

function safeEqual(left, right) {
  const a = Buffer.from(typeof left === "string" ? left : "", "utf8")
  const b = Buffer.from(typeof right === "string" ? right : "", "utf8")
  if (a.length !== b.length || a.length === 0) return false
  return timingSafeEqual(a, b)
}

/* ------------------------------------------------------------------ */
/* options                                                             */
/* ------------------------------------------------------------------ */

function normalizeTenant(value) {
  if (typeof value !== "string") {
    throw authError("invalid_options", "tenantId must be a tenant GUID or verified domain name.")
  }
  const tenantId = value.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,126}$/.test(tenantId) || tenantId.includes("..")) {
    throw authError("invalid_options", "tenantId must be a tenant GUID or verified domain name.")
  }
  return tenantId
}

function normalizeClientId(value) {
  if (typeof value !== "string") {
    throw authError("invalid_options", "clientId must be the application (client) id of a public client.")
  }
  const clientId = value.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/.test(clientId)) {
    throw authError("invalid_options", "clientId must be the application (client) id of a public client.")
  }
  return clientId
}

function normalizeScopes(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw authError("invalid_options", "scopes must be a non-empty array of scope strings.")
  }
  const seen = new Set()
  const scopes = []
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw authError("invalid_options", "scopes must be a non-empty array of scope strings.")
    }
    const scope = entry.trim()
    if (scope === "" || !/^[A-Za-z0-9._~:/-]+$/.test(scope)) {
      throw authError("invalid_options", "scopes must be a non-empty array of scope strings.")
    }
    if (seen.has(scope)) continue
    seen.add(scope)
    scopes.push(scope)
  }
  return scopes
}

/** Callback path: "/" or "/segment[/segment]*" with plain segment characters only. */
function normalizeRedirectPath(value) {
  if (value === undefined) return DEFAULT_REDIRECT_PATH
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_REDIRECT_PATH_LENGTH) {
    throw authError("invalid_options", "redirectPath must be \"/\" or a plain path such as \"/callback\".")
  }
  if (!value.startsWith("/") || value.includes("?") || value.includes("#") || value.includes("//")) {
    throw authError("invalid_options", "redirectPath must be \"/\" or a plain path such as \"/callback\".")
  }
  if (value === "/") return value
  for (const segment of value.slice(1).split("/")) {
    if (segment === "" || segment === "." || segment === ".." || !/^[A-Za-z0-9._~-]+$/.test(segment)) {
      throw authError("invalid_options", "redirectPath must be \"/\" or a plain path such as \"/callback\".")
    }
  }
  return value
}

function normalizeTimeout(value) {
  if (value === undefined) return DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw authError("invalid_options", "timeoutMs must be a positive integer of at most 3600000.")
  }
  return value
}

function normalizeNetworkTimeout(value) {
  if (value === undefined) return DEFAULT_NETWORK_TIMEOUT_MS
  if (!Number.isInteger(value) || value < MIN_NETWORK_TIMEOUT_MS || value > MAX_NETWORK_TIMEOUT_MS) {
    throw authError("invalid_options", "networkTimeoutMs must be an integer between 1000 and 300000.")
  }
  return value
}

function normalizeExtraParams(value) {
  if (value === undefined) return Object.freeze({})
  if (!isPlainObject(value)) {
    throw authError("invalid_options", "extraAuthorizeParams must be an object of string values.")
  }
  const extra = {}
  for (const [key, entry] of Object.entries(value)) {
    if (RESERVED_AUTHORIZE_PARAMS.has(key.toLowerCase())) {
      throw authError("invalid_options", "extraAuthorizeParams must not override reserved OAuth parameters.")
    }
    if (!/^[A-Za-z0-9._~-]+$/.test(key)) {
      throw authError("invalid_options", "extraAuthorizeParams keys must be plain parameter names.")
    }
    if (typeof entry !== "string") {
      throw authError("invalid_options", "extraAuthorizeParams must be an object of string values.")
    }
    extra[key] = entry
  }
  return Object.freeze(extra)
}

function normalizeOptionalString(value, name) {
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.trim() === "") {
    throw authError("invalid_options", name + " must be a non-empty string when provided.")
  }
  return value.trim()
}

function resolveConfig(options) {
  if (!isPlainObject(options)) {
    throw authError("invalid_options", "createEntraClient requires an options object.")
  }
  const tenantId = normalizeTenant(options.tenantId)
  const clientId = normalizeClientId(options.clientId)

  const redirectHost = options.redirectHost === undefined ? "localhost" : options.redirectHost
  if (typeof redirectHost !== "string" || !LOOPBACK_HOSTS.includes(redirectHost)) {
    throw authError("invalid_options", "redirectHost must be \"localhost\" or \"127.0.0.1\".")
  }

  const redirectPort = options.redirectPort === undefined ? 0 : options.redirectPort
  if (!Number.isInteger(redirectPort) || redirectPort < 0 || redirectPort > 65535) {
    throw authError("invalid_options", "redirectPort must be an integer between 0 and 65535.")
  }

  const scopes = options.scopes === undefined ? DEFAULT_SCOPES.slice() : normalizeScopes(options.scopes)
  const fetchImpl = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl
  if (typeof fetchImpl !== "function") {
    throw authError("invalid_options", "fetchImpl must be a function.")
  }

  const openBrowser = options.openBrowser
  if (openBrowser !== undefined && typeof openBrowser !== "function") {
    throw authError("invalid_options", "openBrowser must be a function.")
  }

  return Object.freeze({
    tenantId,
    clientId,
    redirectHost,
    redirectPort,
    redirectPath: normalizeRedirectPath(options.redirectPath),
    scopes: Object.freeze(scopes),
    fetchImpl,
    timeoutMs: normalizeTimeout(options.timeoutMs),
    networkTimeoutMs: normalizeNetworkTimeout(options.networkTimeoutMs),
    prompt: normalizeOptionalString(options.prompt, "prompt"),
    loginHint: normalizeOptionalString(options.loginHint, "loginHint"),
    extraAuthorizeParams: normalizeExtraParams(options.extraAuthorizeParams),
    openBrowser,
  })
}

/* ------------------------------------------------------------------ */
/* loopback listener                                                   */
/* ------------------------------------------------------------------ */

function listenOnce(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen({ port, host, exclusive: true })
  })
}

function trackSockets(server) {
  server.on("connection", (socket) => {
    socket.on("error", () => {})
  })
}

function closeServers(servers) {
  for (const server of servers) {
    try { server.close() } catch {}
    try { server.closeIdleConnections() } catch {}
  }
  const timer = setTimeout(() => {
    for (const server of servers) {
      try { server.closeAllConnections() } catch {}
    }
  }, 250)
  if (typeof timer.unref === "function") timer.unref()
}

async function startLoopback(config, onRequest) {
  const live = { host: config.redirectHost, port: config.redirectPort, servers: [] }
  const listener = (request, response) => onRequest(request, response, live)

  const primary = createServer(listener)
  trackSockets(primary)
  try {
    await listenOnce(primary, live.port, "127.0.0.1")
  } catch {
    try { primary.close() } catch {}
    throw authError("listen_failed", "The loopback callback listener could not start.", { operation: "signIn" })
  }
  live.servers.push(primary)
  live.port = primary.address().port

  // localhost may resolve to ::1 first; bind the same port there too so both families land.
  if (live.host === "localhost") {
    const secondary = createServer(listener)
    trackSockets(secondary)
    try {
      await listenOnce(secondary, live.port, "::1")
      live.servers.push(secondary)
    } catch {
      try { secondary.close() } catch {}
    }
  }

  return {
    port: live.port,
    redirectUri: "http://" + live.host + ":" + live.port + config.redirectPath,
    stop: () => closeServers(live.servers),
  }
}

function isLoopbackAddress(address) {
  return typeof address === "string" && LOOPBACK_ADDRESSES.has(address)
}

function respond(response, status, body, extraHeaders) {
  const text = body
  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(text, "utf8")),
    "Cache-Control": "no-store",
    "Pragma": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "Connection": "close",
  }
  if (extraHeaders !== undefined) Object.assign(headers, extraHeaders)
  try {
    response.writeHead(status, headers)
    response.end(text)
  } catch {}
}

/* ------------------------------------------------------------------ */
/* token plumbing                                                      */
/* ------------------------------------------------------------------ */

function tokenEndpoint(config) {
  return AUTHORITY + "/" + encodeURIComponent(config.tenantId) + TOKEN_PATH
}

/**
 * Bound one HTTP exchange: the caller signal cancels, the timer makes it time out.
 * The two stay distinguishable so a timeout never looks like a user cancellation.
 */
function boundedSignal(timeoutMs, signal) {
  const state = { kind: undefined }
  const controller = new AbortController()
  let timer = null
  let onAbort = null
  const dispose = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (signal !== undefined && onAbort !== null) {
      signal.removeEventListener("abort", onAbort)
      onAbort = null
    }
  }
  if (signal !== undefined) {
    if (signal.aborted === true) {
      state.kind = "cancel"
      controller.abort()
    } else {
      onAbort = () => {
        if (state.kind !== undefined) return
        state.kind = "cancel"
        controller.abort()
      }
      signal.addEventListener("abort", onAbort, { once: true })
    }
  }
  if (timeoutMs !== undefined && state.kind === undefined) {
    timer = setTimeout(() => {
      if (state.kind !== undefined) return
      state.kind = "timeout"
      controller.abort()
    }, timeoutMs)
  }
  return { signal: controller.signal, state, dispose }
}

function abortedFailure(bounded, operation) {
  if (bounded.state.kind === "timeout") {
    return authError("network_timeout", "The token endpoint did not respond in time.", { operation })
  }
  return authError("auth_cancelled", "The sign-in was cancelled.", { operation })
}

async function requestToken(config, form, options) {
  const operation = options.operation
  const bounded = boundedSignal(options.timeoutMs, options.signal)
  const interrupted = new Promise((_, reject) => {
    const rejectAbort = () => reject(abortedFailure(bounded, operation))
    if (bounded.signal.aborted) rejectAbort()
    else bounded.signal.addEventListener("abort", rejectAbort, { once: true })
  })
  let response
  let text = ""
  try {
    if (bounded.signal.aborted) {
      await interrupted
    }
    try {
      response = await Promise.race([interrupted, Promise.resolve().then(() => config.fetchImpl(tokenEndpoint(config), {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Accept": "application/json",
        },
        body: new URLSearchParams(form).toString(),
        signal: bounded.signal,
        redirect: "error",
      }))])
    } catch (error) {
      if (isAbortError(error) || bounded.state.kind !== undefined) throw abortedFailure(bounded, operation)
      throw authError("network_failed", "The token endpoint could not be reached.", { operation })
    }
    try {
      text = await Promise.race([interrupted, response.text()])
    } catch (error) {
      if (isAbortError(error) || bounded.state.kind !== undefined) throw abortedFailure(bounded, operation)
      throw authError("network_failed", "The token endpoint response could not be read.", { operation })
    }
  } finally {
    bounded.dispose()
  }

  const json = parseJson(text)
  const failureCode = operation === "refresh" ? "refresh_failed" : "token_endpoint_failed"

  if (!response.ok) {
    const providerCode = json !== undefined && SAFE_PROVIDER_CODES.has(json.error) ? json.error : undefined
    const traceId = json === undefined ? undefined : extractTraceId(json.error_description)
    const details = { operation }
    if (providerCode !== undefined) details.providerCode = providerCode
    if (traceId !== undefined) details.providerTraceId = traceId
    if (operation === "refresh" && providerCode !== undefined && REAUTH_PROVIDER_CODES.has(providerCode)) {
      details.reauthRequired = true
      throw authError(failureCode, "The saved sign-in can no longer be refreshed; sign in again.", details)
    }
    const message = operation === "refresh"
      ? "The token endpoint rejected the refresh request."
      : "The token endpoint rejected the authorization code."
    throw authError(failureCode, message, details)
  }

  if (json === undefined || typeof json.access_token !== "string" || !/^[\x21-\x7e]+$/.test(json.access_token)) {
    throw authError("token_validation_failed", "The token endpoint returned no usable access token.", { operation })
  }
  return json
}

function buildPayload(json, options) {
  const accessToken = json.access_token
  const lifetime = normalizeExpiresIn(json.expires_in)
  const rotated = typeof json.refresh_token === "string" && json.refresh_token !== ""
    ? json.refresh_token
    : (typeof options.previousRefreshToken === "string" ? options.previousRefreshToken : "")
  const granted = parseScope(json.scope)
  const payload = {
    accessToken,
    expiresAt: Date.now() + lifetime * 1000,
    refreshToken: rotated,
    tokenType: typeof json.token_type === "string" && json.token_type !== "" ? json.token_type : "Bearer",
    scopes: granted === undefined ? options.scopes.slice() : granted,
  }
  const identity = readIdentity(accessToken, json.id_token)
  if (identity !== undefined) payload.identity = identity
  return payload
}

/* ------------------------------------------------------------------ */
/* sign-in                                                             */
/* ------------------------------------------------------------------ */

function resolvePromptChannel(config, session) {
  if (session !== undefined && session !== null && !isPlainObject(session)) {
    throw authError("invalid_options", "session must be an object.")
  }
  const source = isPlainObject(session) ? session : {}
  const notify = source.notify
  if (notify !== undefined && typeof notify !== "function") {
    throw authError("invalid_options", "session.notify must be a function.")
  }
  let opener = source.openBrowser
  if (opener === undefined) opener = config.openBrowser
  if (opener !== undefined && typeof opener !== "function") {
    throw authError("invalid_options", "openBrowser must be a function.")
  }
  if (typeof notify === "function") return { notify: notify.bind(source), openBrowser: undefined }
  if (typeof opener === "function") return { notify: undefined, openBrowser: opener }
  throw authError("no_prompt_channel", "Sign-in needs session.notify or an openBrowser callback to show the URL.", {
    operation: "signIn",
  })
}

function buildAuthorizeUrl(config, values) {
  const url = new URL(AUTHORITY + "/" + encodeURIComponent(config.tenantId) + AUTHORIZE_PATH)
  url.searchParams.set("client_id", config.clientId)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("redirect_uri", values.redirectUri)
  url.searchParams.set("response_mode", "query")
  url.searchParams.set("scope", config.scopes.join(" "))
  url.searchParams.set("state", values.state)
  url.searchParams.set("code_challenge", values.challenge)
  url.searchParams.set("code_challenge_method", "S256")
  if (config.prompt !== undefined) url.searchParams.set("prompt", config.prompt)
  if (config.loginHint !== undefined) url.searchParams.set("login_hint", config.loginHint)
  for (const [key, value] of Object.entries(config.extraAuthorizeParams)) {
    url.searchParams.set(key, value)
  }
  return url.toString()
}

async function signIn(config, session) {
  const channel = resolvePromptChannel(config, session)
  const signal = isPlainObject(session) ? session.signal : undefined
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw authError("invalid_options", "session.signal must be an AbortSignal.")
  }

  if (signal?.aborted) throw authError("auth_cancelled", "The sign-in was cancelled.", { operation: "signIn" })

  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash("sha256").update(verifier, "utf8").digest())
  const expectedState = base64url(randomBytes(32))

  const gate = { settled: false }
  let timer = null
  let onAbort = null
  let resolveOutcome = () => {}
  let rejectOutcome = () => {}
  let loopback = null

  const cleanup = () => {
    if (gate.settled) return false
    gate.settled = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (signal !== undefined && onAbort !== null) {
      signal.removeEventListener("abort", onAbort)
      onAbort = null
    }
    if (loopback !== null) loopback.stop()
    return true
  }

  const fail = (error) => {
    if (!cleanup()) return
    rejectOutcome(error)
  }

  const succeed = (code) => {
    if (!cleanup()) return
    resolveOutcome(code)
  }

  const onCallback = (request, response, live) => {
    const remote = request.socket === null || request.socket === undefined ? undefined : request.socket.remoteAddress
    if (!isLoopbackAddress(remote)) {
      respond(response, 403, "Forbidden.")
      return
    }
    // Only GET may consume the single-use callback; HEAD probes and other verbs never settle the flow.
    if (request.method !== "GET") {
      respond(response, 405, "Method not allowed.", { "Allow": "GET" })
      return
    }
    const expectedHost = live.host + ":" + live.port
    const host = typeof request.headers.host === "string" ? request.headers.host : ""
    if (host !== expectedHost || request.headersDistinct.host?.length !== 1) {
      respond(response, 400, "Unexpected Host header.")
      return
    }
    const target = request.url ?? ""
    const queryStart = target.indexOf("?")
    const path = queryStart < 0 ? target : target.slice(0, queryStart)
    if (path !== config.redirectPath || target.includes("#")) {
      respond(response, 404, "Not found.")
      return
    }
    if (gate.settled) {
      respond(response, 400, "This sign-in is no longer waiting for a callback.")
      return
    }
    const params = new URLSearchParams(queryStart < 0 ? "" : target.slice(queryStart + 1))
    if (["state", "code", "error"].some(key => params.getAll(key).length > 1) || (params.has("code") && params.has("error"))) {
      respond(response, 400, "Malformed callback request.")
      return
    }
    if (!safeEqual(params.get("state"), expectedState)) {
      respond(response, 400, "Invalid state.")
      return
    }
    const providerError = params.get("error")
    if (providerError !== null && providerError !== "") {
      const traceId = extractTraceId(params.get("error_description"))
      respond(response, 200, "Sign-in failed. You can close this window.")
      const details = { operation: "signIn" }
      if (SAFE_PROVIDER_CODES.has(providerError)) details.providerCode = providerError
      if (traceId !== undefined) details.providerTraceId = traceId
      fail(authError("sign_in_failed", "The authorization server returned an error.", details))
      return
    }
    const code = params.get("code")
    if (code === null || code === "") {
      respond(response, 400, "Missing authorization code.")
      return
    }
    respond(response, 200, "Sign-in received. You can close this window.")
    succeed(code)
  }

  loopback = await startLoopback(config, onCallback)

  const outcome = new Promise((resolve, reject) => {
    resolveOutcome = resolve
    rejectOutcome = reject
  })

  if (signal !== undefined) {
    if (signal.aborted === true) {
      cleanup()
      throw authError("auth_cancelled", "The sign-in was cancelled.", { operation: "signIn" })
    }
    onAbort = () => fail(authError("auth_cancelled", "The sign-in was cancelled.", { operation: "signIn" }))
    signal.addEventListener("abort", onAbort, { once: true })
  }

  timer = setTimeout(() => {
    fail(authError("auth_timeout", "The sign-in was not completed in time.", { operation: "signIn" }))
  }, config.timeoutMs)
  if (typeof timer.unref === "function") timer.unref()

  const authorizeUrl = buildAuthorizeUrl(config, {
    redirectUri: loopback.redirectUri,
    state: expectedState,
    challenge,
  })

  const deliver = channel.notify ?? channel.openBrowser
  Promise.resolve().then(() => deliver(authorizeUrl)).catch(() => {
    fail(authError("notify_failed", "The sign-in URL could not be delivered to the user.", { operation: "signIn" }))
  })

  const code = await outcome

  const json = await requestToken(config, {
    client_id: config.clientId,
    grant_type: "authorization_code",
    code,
    redirect_uri: loopback.redirectUri,
    code_verifier: verifier,
    scope: config.scopes.join(" "),
  }, { operation: "signIn", signal, timeoutMs: config.networkTimeoutMs })

  const payload = buildPayload(json, { scopes: config.scopes })
  if (payload.refreshToken === "") delete payload.refreshToken
  return payload
}

/* ------------------------------------------------------------------ */
/* refresh                                                             */
/* ------------------------------------------------------------------ */

async function refreshTokens(config, payload, signal) {
  if (!isPlainObject(payload)) {
    throw authError("invalid_payload", "refresh requires a sign-in payload.", { operation: "refresh" })
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw authError("invalid_options", "signal must be an AbortSignal.")
  }
  const refreshToken = payload.refreshToken
  if (typeof refreshToken !== "string" || refreshToken === "") {
    throw authError("no_refresh_token", "The sign-in payload carries no refresh token; sign in again.", {
      operation: "refresh",
      reauthRequired: true,
    })
  }

  const json = await requestToken(config, {
    client_id: config.clientId,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scope: config.scopes.join(" "),
  }, { operation: "refresh", signal, timeoutMs: config.networkTimeoutMs })

  return buildPayload(json, { scopes: config.scopes, previousRefreshToken: refreshToken })
}

/* ------------------------------------------------------------------ */
/* public factory                                                      */
/* ------------------------------------------------------------------ */

export function createEntraClient(options) {
  const config = resolveConfig(options)
  return Object.freeze({
    signIn: (session) => signIn(config, session),
    refresh: (payload, signal) => refreshTokens(config, payload, signal),
  })
}

export default createEntraClient