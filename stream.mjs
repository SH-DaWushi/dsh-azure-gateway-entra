/**
 * OpenAI-compatible chat completions transport and DSH stream translation.
 *
 * Scope: one independent, dependency-free module. It owns the HTTPS wire request
 * to an Azure AI Gateway OpenAI-compatible route (`.../v1/chat/completions`),
 * the server-sent-events framing, and the translation into the DeepSeek Harness
 * `StreamChunk` vocabulary (@deepseek-ai/dsh-llm 0.3.0-rc.1,
 * packages/llm/llm/src/types.ts).
 *
 * Design rules:
 * - No imports. The module must load in any node_modules layout, and under
 *   `node --test`, without the harness packages installed.
 * - The caller owns the credential. `accessToken` is written to exactly one
 *   place, the Authorization header, and is scrubbed from every diagnostic this
 *   module produces. Nothing here logs.
 * - Redirects are refused (`redirect: 'error'`): a gateway must never bounce a
 *   bearer token to another origin.
 * - Failures are thrown, never emitted as terminal chunks. The thrown error
 *   carries a frozen `failure` object shaped like `LlmFailure`, so
 *   `LlmRuntime.adapterStream()` normalizes it into a terminal
 *   `finish { kind: 'error' | 'aborted', failure }` exactly as it does for the
 *   built-in adapters.
 * - Native managed routes can send Host-resolved image parts in user and tool
 *   history. Unresolved image references and file blocks are refused.
 *
 * @module azure-gateway-entra/stream
 */

/** Path appended to a base endpoint that does not already name the operation. */
const CHAT_COMPLETIONS_SUFFIX = '/chat/completions'

/** Bound on provider-supplied failure text kept in a diagnostic message. */
const MAX_ERROR_DETAIL_CHARS = 500

/** Bound on bytes read from a failed response body. */
const MAX_ERROR_BODY_BYTES = 65536

/** Depth bound on a thrown error cause chain rendered into a diagnostic. */
const MAX_CAUSE_DEPTH = 4

/** Prefix for a tool-call id the gateway failed to supply. */
const SYNTHETIC_TOOL_ID_PREFIX = 'call_'

/**
 * Every failure code this module raises. The set is a subset of
 * `LLM_FAILURE_CODES` from @deepseek-ai/dsh-llm, plus the `HTTP_<status>`
 * catch-all the runtime also understands, so a retry policy can name any of
 * them directly.
 */
export const CHAT_COMPLETIONS_FAILURE_CODES = Object.freeze([
  'ABORTED',
  'AUTH',
  'CONTENT_REFUSED',
  'CONTEXT_WINDOW_EXCEEDED',
  'EMPTY_RESPONSE',
  'INVALID_CONFIG',
  'INVALID_REQUEST',
  'INVALID_TOOL_ARGUMENTS',
  'MALFORMED_RESPONSE',
  'MISSING_CREDENTIAL',
  'QUOTA',
  'RATE_LIMIT',
  'SERVER',
  'STREAM_CLOSED',
  'TIMEOUT',
  'TRANSPORT',
  'UNSUPPORTED_CONTENT',
])

/**
 * One chat completions failure.
 *
 * The class is deliberately not `LlmError`: this module carries no dependency on
 * the harness packages. `dsh-llm` normalization trusts a foreign error whose own
 * `failure` property validates and whose own `code` matches it, so this shape
 * reaches the runtime as the same `LlmFailure` a built-in adapter would raise.
 *
 * `message` (and therefore `failure.message`) is a module-authored summary,
 * optionally with fixed diagnostic labels and allowlisted error identifiers.
 * Gateway-supplied wording is used only for classification, then discarded: a
 * gateway error body can quote the request, and a request can quote company data.
 */
export class ChatCompletionsStreamError extends Error {
  /**
   * @param {string} message - non-empty fixed summary written by this module.
   * @param {string} code - stable machine-routing code from CHAT_COMPLETIONS_FAILURE_CODES.
   * @param {{ status?: number, requestId?: string, providerRetryAfterMs?: number, detail?: string, cause?: unknown }} [details]
   *   optional provider facts and scrubbed local diagnostic detail.
   */
  constructor(message, code, details) {
    if (typeof message !== 'string' || message.length === 0) {
      throw new Error('ChatCompletionsStreamError message must be a non-empty string')
    }
    if (typeof code !== 'string' || code.length === 0) {
      throw new Error('ChatCompletionsStreamError code must be a non-empty string')
    }
    const options = details === undefined ? {} : details
    const status = options.status
    if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599)) {
      throw new Error('ChatCompletionsStreamError status must be an integer from 100 through 599')
    }
    const delay = options.providerRetryAfterMs
    if (delay !== undefined && (!Number.isFinite(delay) || delay <= 0)) {
      throw new Error('ChatCompletionsStreamError providerRetryAfterMs must be a positive finite number')
    }
    const requestId = options.requestId
    if (requestId !== undefined && (typeof requestId !== 'string' || requestId.length === 0)) {
      throw new Error('ChatCompletionsStreamError requestId must be a non-empty string')
    }
    if (options.cause === undefined) super(message)
    else super(message, { cause: options.cause })
    this.name = 'ChatCompletionsStreamError'
    /** Stable machine-routing code. */
    this.code = code
    if (status !== undefined) {
      /** HTTP status observed at the gateway boundary, when the failure had one. */
      this.status = status
    }
    if (requestId !== undefined) {
      /** Opaque gateway-issued request identifier, when one was returned. */
      this.requestId = requestId
    }
    if (delay !== undefined) {
      /** Positive gateway-requested delay before another attempt, in milliseconds. */
      this.providerRetryAfterMs = delay
    }
    if (typeof options.detail === 'string' && options.detail.length > 0) {
      /**
       * Scrubbed local wording kept for diagnostics only. It is deliberately
       * outside `failure` and outside `message`, so no user-facing surface shows it.
       */
      this.detail = options.detail
    }
    /** Serializable facts in the provider-neutral `LlmFailure` shape. */
    this.failure = Object.freeze({
      message,
      code,
      ...(status === undefined ? {} : { status }),
      ...(requestId === undefined ? {} : { requestId }),
      ...(delay === undefined ? {} : { providerRetryAfterMs: delay }),
    })
  }
}

/**
 * Resolve the absolute HTTPS endpoint for the chat completions operation.
 *
 * A trailing `chat/completions` is preserved; any other path (for example
 * `.../default/models/openai/v1`) gets the operation appended. Query parameters
 * such as `api-version` are preserved; the fragment is dropped.
 *
 * @param {string | URL} endpoint - gateway base or operation URL.
 * @returns {URL} the operation URL.
 * @throws {ChatCompletionsStreamError} INVALID_CONFIG when the endpoint is not an
 *   absolute https URL or embeds its own credentials.
 */
export function chatCompletionsUrl(endpoint) {
  let url
  try {
    url = endpoint instanceof URL ? new URL(endpoint.href) : new URL(String(endpoint))
  } catch (error) {
    throw fail('INVALID_CONFIG', 'chat completions endpoint is not an absolute URL', { cause: error })
  }
  if (url.protocol !== 'https:') {
    throw fail('INVALID_CONFIG', 'chat completions endpoint must use https, got ' + url.protocol)
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw fail('INVALID_CONFIG', 'chat completions endpoint must not embed credentials')
  }
  url.hash = ''
  const pathname = url.pathname.replace(/\/+$/, '')
  url.pathname = pathname.endsWith(CHAT_COMPLETIONS_SUFFIX) ? pathname : pathname + CHAT_COMPLETIONS_SUFFIX
  return url
}

/**
 * Stream one OpenAI-compatible chat completion as harness chunks.
 *
 * Argument validation and request serialization happen synchronously, so a
 * misconfigured route fails at dispatch instead of mid-stream. The returned
 * async iterable performs the request when it is first iterated.
 *
 * @param {{
 *   endpoint: string | URL,
 *   accessToken: string,
 *   options: object,
 *   wireModel?: string,
 *   modelCapabilities?: object,
 *   attributionHeaders?: Record<string, string>,
 *   fetchImpl?: Function,
 *   signal?: AbortSignal,
 * }} request
 *   `endpoint` is an https base or operation URL; `accessToken` is the
 *   caller-owned Entra token used only as a bearer credential; `options` is the
 *   harness `GenerateOptions`; `wireModel` overrides only the gateway-visible
 *   `model` field, so a DSH alias keeps its exact id in `options`; `modelCapabilities` supplies the configured
 *   route controls; `attributionHeaders` is merged into the request
 *   headers; `fetchImpl` overrides the global fetch; `signal` is an extra
 *   cancellation source combined with `options.signal`.
 * @returns {AsyncIterable<object>} harness `StreamChunk` values.
 * @throws {ChatCompletionsStreamError} synchronously for an unusable request.
 */
export function streamChatCompletions(request) {
  const prepared = prepareRequest(request)
  return run(prepared)
}

// ---------------------------------------------------------------------------
// Request preparation
// ---------------------------------------------------------------------------

/** Validate one call and serialize its wire request. @returns the dispatch plan. */
function prepareRequest(request) {
  if (request === null || typeof request !== 'object') {
    throw fail('INVALID_CONFIG', 'chat completions request must be an object')
  }
  const accessToken = request.accessToken
  if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
    throw fail('MISSING_CREDENTIAL', 'chat completions request needs an access token')
  }
  const url = chatCompletionsUrl(request.endpoint)
  const options = request.options
  if (options === null || typeof options !== 'object') {
    throw fail('INVALID_REQUEST', 'chat completions request needs harness generate options')
  }
  const capability = request.modelCapabilities
  const wireModel = request.wireModel
  if (wireModel !== undefined && (typeof wireModel !== 'string' || wireModel.trim().length === 0)) {
    throw fail('INVALID_CONFIG', 'chat completions wireModel must be a non-empty string when supplied')
  }
  assertChatCompletionsCapabilities(options, capability)
  const body = buildRequestBody(options, capability, wireModel)
  const bodyJson = JSON.stringify(body)
  const headers = buildHeaders(accessToken, request.attributionHeaders)
  const fetchImpl = request.fetchImpl === undefined ? globalThis.fetch : request.fetchImpl
  if (typeof fetchImpl !== 'function') {
    throw fail('INVALID_CONFIG', 'chat completions request needs a fetch implementation')
  }
  const extra = request.signal
  if (extra !== undefined && extra !== null && typeof extra.aborted !== 'boolean') {
    throw fail('INVALID_CONFIG', 'chat completions signal must be an AbortSignal')
  }
  const callerSignal = combineSignals(options.signal, extra)
  return { url: url.href, bodyJson, headers, fetchImpl, callerSignal, accessToken }
}

/** Combine the harness signal with the optional caller signal. */
function combineSignals(primary, extra) {
  const signals = []
  if (primary !== undefined && primary !== null) signals.push(primary)
  if (extra !== undefined && extra !== null) signals.push(extra)
  if (signals.length === 0) return undefined
  if (signals.length === 1) return signals[0]
  return AbortSignal.any(signals)
}

/**
 * Build the request headers.
 *
 * Attribution headers are merged first, folded to lowercase so an attribution
 * entry with different casing cannot survive beside the transport's own. The
 * three headers this transport owns are written afterwards, so caller-supplied
 * attribution can never replace the credential, the content type, or the
 * stream negotiation.
 */
function buildHeaders(accessToken, attributionHeaders) {
  const headers = {}
  if (attributionHeaders !== null && typeof attributionHeaders === 'object') {
    for (const name of Object.keys(attributionHeaders)) {
      const value = attributionHeaders[name]
      if (name.length === 0 || typeof value !== 'string' || value.length === 0) continue
      headers[name.toLowerCase()] = value
    }
  }
  headers['content-type'] = 'application/json'
  headers.accept = 'text/event-stream'
  headers.authorization = 'Bearer ' + accessToken
  return headers
}

/**
 * Serialize one harness request as a chat completions body.
 *
 * Provider-neutral history maps onto the OpenAI roles: system and developer
 * messages become `system`, assistant tool-call blocks become `tool_calls`, and
 * tool results become `tool` messages keyed by their call id.
 *
 * @param {object} options - harness `GenerateOptions`.
 * @param {object | undefined} capability - validated configured route controls.
 * @param {string | undefined} wireModel - gateway model id when it differs from `options.model`.
 * @returns {object} the JSON body.
 */
function buildRequestBody(options, capability, wireModel) {
  if (typeof options.model !== 'string' || options.model.length === 0) {
    throw fail('INVALID_REQUEST', 'chat completions request needs a model id')
  }
  const messages = buildMessages(options)
  if (messages.length === 0) {
    throw fail('INVALID_REQUEST', 'chat completions request needs at least one message')
  }
  const body = {
    model: wireModel ?? options.model,
    stream: true,
    stream_options: { include_usage: true },
    messages,
  }
  const tools = buildTools(options.tools)
  if (tools !== undefined) body.tools = tools
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature
  }
  if (typeof options.maxTokens === 'number' && Number.isInteger(options.maxTokens) && options.maxTokens > 0) {
    // `max_tokens` is deprecated on current chat completions models (the GPT-5/6
    // family rejects it); `max_completion_tokens` is the supported output cap.
    body.max_completion_tokens = options.maxTokens
  }
  if (Array.isArray(options.stop) && options.stop.length > 0) {
    const stop = options.stop.filter(entry => typeof entry === 'string' && entry.length > 0)
    if (stop.length > 0) body.stop = stop
  }
  const effort = selectReasoningEffort(options, capability)
  if (effort !== undefined) body.reasoning_effort = effort
  return body
}

/**
 * Refuse incompatible controls without dropping tools or explicit options.
 *
 * The adapter calls this before acquiring credentials, which may refresh over
 * the network. The standalone transport repeats it before serializing a request.
 * Direct transport calls without a capability record retain legacy behavior.
 */
export function assertChatCompletionsCapabilities(options, capability) {
  if (capability === undefined) return
  if (!isObject(capability)) throw fail('INVALID_CONFIG', 'chat completions capability record must be an object')
  if (capability.apiStyle !== undefined && capability.apiStyle !== 'chat-completions') {
    throw fail('INVALID_CONFIG', 'this plugin supports Chat Completions only; use a different adapter for the Responses API')
  }
  if (capability.toolSupport === 'unsupported' && Array.isArray(options.tools) && options.tools.length > 0) {
    throw fail('INVALID_CONFIG', 'the configured model does not support tool calls with Chat Completions. '
      + 'This is a model capability limit, not a gateway failure. Select a tool-capable model '
      + 'or use a separate adapter with a supported Responses API route.')
  }
  if (options.temperature !== undefined && capability.temperatureSupport !== true) {
    throw fail('INVALID_CONFIG', 'this model is not configured to accept temperature; remove temperature '
      + 'or enable temperatureSupport only for a verified deployment')
  }
  if (options.stop !== undefined && !(Array.isArray(options.stop) && options.stop.length === 0)
    && capability.stopSupport !== true) {
    throw fail('INVALID_CONFIG', 'this model is not configured to accept stop sequences; remove stop '
      + 'or enable stopSupport only for a verified deployment')
  }
  selectReasoningEffort(options, capability)
}

/**
 * Resolve the declared reasoning efforts of one route.
 *
 * A route may declare a selectable list (`reasoningEfforts`, the multi-effort
 * form) or the legacy single `reasoningEffort` that this plugin shipped first.
 * An empty declared list means "no reasoning control", which is how a migrated
 * configuration that never declared an effort travels.
 */
function declaredEfforts(capability) {
  const declared = capability.reasoningEfforts
  const legacy = capability.reasoningEffort
  if (declared === undefined) return legacy === undefined ? [] : [legacy]
  if (!Array.isArray(declared)
    || declared.some(id => typeof id !== 'string' || id.length === 0)
    || new Set(declared).size !== declared.length) {
    throw fail('INVALID_CONFIG', 'chat completions reasoningEfforts must be a list of distinct effort ids')
  }
  return declared.length === 0 && legacy !== undefined ? [legacy] : declared
}

/**
 * Select the reasoning effort one call sends.
 *
 * A caller-selected effort must be one the route declares; otherwise the call
 * fails before dispatch instead of silently sending an unverified value. The
 * adapter-configured default applies only when the caller omits one, and a
 * route that declares efforts but no default sends none, preserving the
 * provider's own default.
 *
 * @returns {string | undefined} the effort to send, or undefined to omit the field.
 */
function selectReasoningEffort(options, capability) {
  if (capability === undefined) return undefined
  const efforts = declaredEfforts(capability)
  const configuredDefault = capability.defaultReasoningEffort ?? capability.reasoningEffort
  if (configuredDefault !== undefined && !efforts.includes(configuredDefault)) {
    throw fail('INVALID_CONFIG', 'the configured default reasoning effort is not part of the declared reasoning efforts')
  }
  const requested = options.reasoningEffort
  if (requested !== undefined && !efforts.includes(requested)) {
    throw fail('INVALID_CONFIG', 'the requested reasoning effort is not configured for this model; '
      + 'use the configured effort or omit reasoningEffort')
  }
  return requested ?? configuredDefault
}

/** Map the declared tools, or undefined when the request declares none. */
function buildTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map(tool => {
    if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string' || tool.name.length === 0) {
      throw fail('INVALID_REQUEST', 'chat completions request has a tool without a name')
    }
    const parameters = tool.parameters !== null && typeof tool.parameters === 'object'
      ? tool.parameters
      : { type: 'object', properties: {} }
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters,
      },
    }
  })
}

/** Map the request history onto chat completions messages. */
function buildMessages(options) {
  const messages = []
  let toolImages = []
  function flushToolImages() {
    if (toolImages.length === 0) return
    messages.push({ role: 'user', content: [
      { type: 'text', text: 'Attached image(s) from tool result:' }, ...toolImages,
    ] })
    toolImages = []
  }
  if (typeof options.system === 'string' && options.system.trim().length > 0) {
    messages.push({ role: 'system', content: options.system })
  }
  const history = Array.isArray(options.messages) ? options.messages : []
  for (const message of history) {
    if (message === null || typeof message !== 'object') {
      throw fail('INVALID_REQUEST', 'chat completions request has a message without a role')
    }
    if (message.role !== 'tool') flushToolImages()
    switch (message.role) {
      case 'system':
      case 'developer': {
        // Developer messages carry system-level updates plus tool-change blocks
        // that the runtime already projected into the declaration list.
        const text = contentOf(message.content, message.role)
        if (text.trim().length > 0) messages.push({ role: 'system', content: text })
        break
      }
      case 'user': {
        const content = contentOf(message.content, 'user')
        if (content.length > 0) messages.push({ role: 'user', content })
        break
      }
      case 'assistant': {
        const text = contentOf(message.content, 'assistant')
        const calls = toolCallsOf(message.content)
        if (text.length === 0 && calls.length === 0) break
        messages.push({
          role: 'assistant',
          content: text.length === 0 ? null : text,
          ...(calls.length === 0 ? {} : { tool_calls: calls }),
        })
        break
      }
      case 'tool': {
        const callId = message.toolCallId !== undefined && message.toolCallId !== null
          ? message.toolCallId
          : message.source !== null && typeof message.source === 'object' ? message.source.callId : undefined
        if (typeof callId !== 'string' || callId.length === 0) {
          throw fail('INVALID_REQUEST', 'chat completions tool result has no tool call id')
        }
        const content = contentOf(message.content, 'tool')
        if (typeof content === 'string') {
          messages.push({ role: 'tool', tool_call_id: callId, content })
          break
        }
        const text = content.filter(part => part.type === 'text').map(part => part.text).join('')
        messages.push({ role: 'tool', tool_call_id: callId, content: text || '(see attached image)' })
        // Chat Completions tool messages carry text only. Emit images after the
        // whole group of tool responses so every pending call id is answered first.
        toolImages.push(...content.filter(part => part.type === 'image_url'))
        break
      }
      default:
        throw fail('UNSUPPORTED_CONTENT', 'chat completions cannot represent message role ' + String(message.role))
    }
  }
  flushToolImages()
  return messages
}

/**
 * Build a data URL only from a Host-resolved image, never a caller-supplied URL.
 * @param {object} image - a managed request's base64 image part.
 * @returns {string} the wire data URL.
 */
export function imageDataUrl(image) {
  const { data, mediaType } = image
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)
    || typeof data !== 'string' || data.length === 0 || data.length % 4 !== 0
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw fail('UNSUPPORTED_CONTENT', 'the request image must be resolved by the Host to base64 image data')
  }
  return `data:${mediaType};base64,${data}`
}

/** Preserve text-only messages as strings, and keep the order of mixed parts. */
function contentOf(content, role) {
  if (!Array.isArray(content)) return ''
  const parts = []
  let hasImage = false
  for (const block of content) {
    if (block === null || typeof block !== 'object') {
      throw fail('INVALID_REQUEST', 'chat completions ' + role + ' content block is not an object')
    }
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.length > 0) parts.push({ type: 'text', text: block.text })
        break
      case 'image':
        if (role !== 'user' && role !== 'tool') {
          throw fail('UNSUPPORTED_CONTENT', 'chat completions cannot represent an image in a ' + role + ' message')
        }
        hasImage = true
        parts.push({ type: 'image_url', image_url: { url: imageDataUrl(block) } })
        break
      case 'reasoning':
      case 'tool-call':
      case 'tool-addition':
      case 'tool-removal':
        break
      default:
        throw fail('UNSUPPORTED_CONTENT', 'chat completions cannot represent ' + role + ' content block ' + String(block.type))
    }
  }
  return hasImage ? parts : parts.map(part => part.text).join('')
}

/** Map assistant tool-call blocks onto the wire tool_calls array. */
function toolCallsOf(content) {
  const calls = []
  if (!Array.isArray(content)) return calls
  for (const block of content) {
    if (block === null || typeof block !== 'object' || block.type !== 'tool-call') continue
    if (typeof block.id !== 'string' || block.id.length === 0) {
      throw fail('INVALID_REQUEST', 'chat completions history has a tool call without an id')
    }
    if (typeof block.name !== 'string' || block.name.length === 0) {
      throw fail('INVALID_REQUEST', 'chat completions history has a tool call without a name')
    }
    calls.push({
      id: block.id,
      type: 'function',
      function: {
        name: block.name,
        arguments: typeof block.arguments === 'string' ? block.arguments : '{}',
      },
    })
  }
  return calls
}

// ---------------------------------------------------------------------------
// Dispatch and streaming
// ---------------------------------------------------------------------------

/** Open the response, owning cancellation for the whole request. */
async function* run(prepared) {
  const consumer = new AbortController()
  const callerSignal = prepared.callerSignal
  const requestSignal = callerSignal === undefined
    ? consumer.signal
    : AbortSignal.any([consumer.signal, callerSignal])
  try {
    throwIfAborted(callerSignal)
    const response = await openResponse(prepared, requestSignal, callerSignal)
    throwIfAborted(callerSignal)
    const contentType = readHeader(response.headers, 'content-type')
    if (contentType !== undefined && contentType.toLowerCase().includes('application/json')) {
      throw await jsonBodyFailure(response, prepared.accessToken)
    }
    const body = response.body
    if (body === null || body === undefined || typeof body.getReader !== 'function') {
      throw fail('MALFORMED_RESPONSE', 'chat completions response carried no readable body')
    }
    const state = createState()
    try {
      for await (const payload of readSseData(body, requestSignal)) {
        throwIfAborted(callerSignal)
        const chunks = acceptPayload(payload, state, response, prepared.accessToken)
        for (const chunk of chunks) yield chunk
        if (state.done) break
      }
    } catch (error) {
      throw asStreamFailure(error, callerSignal, prepared.accessToken)
    }
    yield* settle(state, prepared.accessToken)
  } finally {
    // The consumer stopped early or the request settled: release the socket.
    consumer.abort()
  }
}

/** Perform one POST and refuse anything but a successful response. */
async function openResponse(prepared, requestSignal, callerSignal) {
  const init = {
    method: 'POST',
    headers: prepared.headers,
    body: prepared.bodyJson,
    // A gateway that answers with a redirect would forward the bearer token to
    // an origin this module never chose, so the transport refuses to follow one.
    redirect: 'error',
    signal: requestSignal,
  }
  let response
  try {
    response = await prepared.fetchImpl(prepared.url, init)
  } catch (error) {
    if (callerSignal !== undefined && callerSignal.aborted === true) throw abortedFailure(error)
    if (requestSignal.aborted === true) throw abortedFailure(error)
    throw transportFailure(error, prepared.accessToken)
  }
  if (response === null || typeof response !== 'object' || typeof response.status !== 'number') {
    throw fail('MALFORMED_RESPONSE', 'chat completions transport returned no HTTP response')
  }
  if (response.status < 200 || response.status > 299) {
    const text = await readBodyText(response, MAX_ERROR_BODY_BYTES)
    let payload
    try { payload = JSON.parse(text) } catch { payload = text }
    throw providerFailure(payload, response.status, response.headers, prepared.accessToken, 'http-response')
  }
  return response
}

/** Build the failure for a successful status that carried a JSON body. */
async function jsonBodyFailure(response, accessToken) {
  const text = await readBodyText(response, MAX_ERROR_BODY_BYTES)
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return fail('MALFORMED_RESPONSE', 'chat completions returned an unreadable JSON body', { status: response.status })
  }
  if (parsed !== null && typeof parsed === 'object' && parsed.error !== undefined && parsed.error !== null) {
    return providerFailure(parsed, response.status, response.headers, accessToken, 'json-response')
  }
  return fail('MALFORMED_RESPONSE', 'chat completions returned a JSON body instead of an event stream', {
    status: response.status,
  })
}

/** Read at most `limit` bytes of a response body as text. */
async function readBodyText(response, limit) {
  const body = response.body
  if (body === null || body === undefined || typeof body.getReader !== 'function') {
    try {
      const text = await response.text()
      return typeof text === 'string' ? text : ''
    } catch (error) {
      return ''
    }
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  try {
    while (bytes < limit) {
      const chunk = await reader.read()
      if (chunk.done === true) break
      bytes += chunk.value.byteLength
      text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
  } catch (error) {
    // A truncated read keeps whatever already arrived; the failure is reported
    // by the caller with the partial detail.
  } finally {
    try {
      await reader.cancel()
    } catch (error) {
      // The stream is already released or errored; nothing left to cancel.
    }
  }
  return text
}

// ---------------------------------------------------------------------------
// SSE framing
// ---------------------------------------------------------------------------

/**
 * Decode one event stream into complete `data` payloads.
 *
 * Framing follows the SSE grammar closely enough for chat completions: fields
 * are split on line breaks, `data:` values accumulate until a blank line, and
 * comments and non-data fields are ignored. The read is raced against the abort
 * signal so cancellation settles promptly even when a body stream ignores it.
 */
async function* readSseData(body, signal) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines = []
  const pushLine = (line) => {
    if (line.length === 0) {
      if (dataLines.length === 0) return undefined
      const payload = dataLines.join('\n')
      dataLines = []
      return payload
    }
    if (line.charAt(0) === ':') return undefined
    if (line.slice(0, 5) !== 'data:') return undefined
    let value = line.slice(5)
    if (value.charAt(0) === ' ') value = value.slice(1)
    dataLines.push(value)
    return undefined
  }
  try {
    while (true) {
      const chunk = await readWithAbort(reader, signal)
      const done = chunk.done === true
      buffer += done ? decoder.decode() : decoder.decode(chunk.value, { stream: true })
      const payloads = []
      let start = 0
      for (let index = 0; index < buffer.length; index += 1) {
        if (buffer.charCodeAt(index) !== 10) continue
        let line = buffer.slice(start, index)
        if (line.length > 0 && line.charCodeAt(line.length - 1) === 13) line = line.slice(0, line.length - 1)
        const payload = pushLine(line)
        if (payload !== undefined) payloads.push(payload)
        start = index + 1
      }
      buffer = buffer.slice(start)
      for (const payload of payloads) yield payload
      if (done) break
    }
    if (buffer.length > 0) {
      let tail = buffer
      if (tail.charCodeAt(tail.length - 1) === 13) tail = tail.slice(0, tail.length - 1)
      const payload = pushLine(tail)
      if (payload !== undefined) yield payload
    }
    if (dataLines.length > 0) {
      const payload = dataLines.join('\n')
      dataLines = []
      yield payload
    }
  } finally {
    try {
      await reader.cancel()
    } catch (error) {
      // The body already ended or was aborted by the transport.
    }
  }
}

/** Read one chunk, rejecting as soon as the signal aborts. */
function readWithAbort(reader, signal) {
  if (signal === undefined) return reader.read()
  if (signal.aborted === true) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then((value) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }, (error) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
  })
}

/** The reason carried by an aborted signal, normalized to an Error. */
function abortReason(signal) {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  return new Error('chat completions request aborted')
}

// ---------------------------------------------------------------------------
// Translation
// ---------------------------------------------------------------------------

/** Fresh translation state for one response. */
function createState() {
  return {
    blocks: [],
    nextIndex: 0,
    textBlock: undefined,
    reasoningBlock: undefined,
    toolCalls: new Map(),
    finish: undefined,
    refusal: undefined,
    usage: undefined,
    sawDone: false,
    done: false,
  }
}

/**
 * Translate one SSE payload into chunks.
 *
 * @param {string} payload - one complete `data` value.
 * @param {object} state - translation state, mutated in place.
 * @param {object} response - the originating response, for header facts.
 * @param {string} accessToken - credential to scrub from any diagnostic.
 * @returns {object[]} chunks to emit, in order.
 */
function acceptPayload(payload, state, response, accessToken) {
  const text = payload.trim()
  if (text.length === 0) return []
  if (text === '[DONE]') {
    state.sawDone = true
    state.done = true
    return []
  }
  let event
  try {
    event = JSON.parse(text)
  } catch (error) {
    throw fail('MALFORMED_RESPONSE', 'chat completions stream contains invalid JSON')
  }
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    throw fail('MALFORMED_RESPONSE', 'chat completions stream contains a non-object event')
  }
  if (event.error !== undefined && event.error !== null) {
    // An in-band failure carries no HTTP status; the wording decides the code.
    throw providerFailure(event, undefined, response.headers, accessToken, 'event-stream')
  }
  if (event.usage !== undefined && event.usage !== null) {
    const usage = mapUsage(event.usage)
    if (usage !== undefined) state.usage = usage
  }
  const chunks = []
  const choices = Array.isArray(event.choices) ? event.choices : []
  for (const choice of choices) {
    if (choice === null || typeof choice !== 'object') {
      throw fail('MALFORMED_RESPONSE', 'chat completions stream contains a non-object choice')
    }
    if (choice.index !== undefined && choice.index !== 0) continue
    if (state.finish !== undefined || state.refusal !== undefined) {
      throw fail('MALFORMED_RESPONSE', 'chat completions stream continued after its finish reason')
    }
    const delta = choice.delta
    if (delta !== null && typeof delta === 'object') {
      acceptDelta(delta, state, chunks)
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      acceptFinishReason(choice.finish_reason, state)
    }
  }
  return chunks
}

/** Translate one delta object into block chunks. */
function acceptDelta(delta, state, chunks) {
  const reasoning = typeof delta.reasoning_content === 'string'
    ? delta.reasoning_content
    : typeof delta.reasoning === 'string' ? delta.reasoning : ''
  if (reasoning.length > 0) {
    if (state.reasoningBlock === undefined) {
      state.reasoningBlock = { index: state.nextIndex, kind: 'reasoning', text: '' }
      state.nextIndex += 1
      state.blocks.push(state.reasoningBlock)
      chunks.push({ type: 'block-start', index: state.reasoningBlock.index, blockType: 'reasoning' })
    }
    state.reasoningBlock.text += reasoning
    chunks.push({ type: 'reasoning-delta', index: state.reasoningBlock.index, text: reasoning })
  }
  if (typeof delta.content === 'string' && delta.content.length > 0) {
    if (state.textBlock === undefined) {
      state.textBlock = { index: state.nextIndex, kind: 'text', text: '' }
      state.nextIndex += 1
      state.blocks.push(state.textBlock)
      chunks.push({ type: 'block-start', index: state.textBlock.index, blockType: 'text' })
    }
    state.textBlock.text += delta.content
    chunks.push({ type: 'text-delta', index: state.textBlock.index, text: delta.content })
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const call of delta.tool_calls) acceptToolCallDelta(call, state, chunks)
  } else if (delta.function_call !== null && typeof delta.function_call === 'object') {
    // Deprecated single-call shape; it is the same call at wire index 0.
    acceptToolCallDelta({ index: 0, function: delta.function_call }, state, chunks)
  }
}

/** Translate one streaming tool call into its block chunks. */
function acceptToolCallDelta(call, state, chunks) {
  if (call === null || typeof call !== 'object') {
    throw fail('MALFORMED_RESPONSE', 'chat completions stream contains a non-object tool call')
  }
  const fragment = call.function !== null && typeof call.function === 'object' ? call.function : {}
  const idFragment = typeof call.id === 'string' ? call.id : ''
  const nameFragment = typeof fragment.name === 'string' ? fragment.name : ''
  const argumentsFragment = typeof fragment.arguments === 'string' ? fragment.arguments : ''
  // The wire index is what correlates a call's fragments, so a repeated index is
  // normally the same call continuing. A gateway that restarts its numbering and
  // reuses an index for a different call still names a new id, and that (or an
  // absent or negative index) opens a fresh block instead of corrupting the
  // previous one.
  const declared = Number.isSafeInteger(call.index) && call.index >= 0 ? call.index : undefined
  let wireIndex = declared === undefined ? 'none:' + String(state.toolCalls.size) : String(declared)
  let entry = state.toolCalls.get(wireIndex)
  // A new id on an index that already named a different call is a restarted
  // numbering, so it opens its own block. A new id with no function name is the
  // same call correcting an id it sent late, and stays on its existing block.
  if (entry !== undefined
    && idFragment.length > 0
    && entry.id.length > 0
    && entry.id !== idFragment
    && nameFragment.length > 0
    && entry.name.length > 0) {
    let duplicate = 1
    while (state.toolCalls.has(wireIndex + '#' + String(duplicate))) duplicate += 1
    wireIndex = wireIndex + '#' + String(duplicate)
    entry = undefined
  }
  if (entry === undefined) {
    entry = {
      index: state.nextIndex,
      kind: 'tool-call',
      id: '',
      name: '',
      arguments: '',
      pendingName: '',
      pendingArguments: '',
      pendingIdChange: false,
      announced: false,
      synthetic: false,
    }
    state.nextIndex += 1
    state.toolCalls.set(wireIndex, entry)
    state.blocks.push(entry)
  }
  if (idFragment.length > 0) {
    // The gateway's own id always wins over a placeholder this module minted.
    if (entry.id !== idFragment && entry.announced) entry.pendingIdChange = true
    entry.id = idFragment
    entry.synthetic = false
  } else if (entry.id.length === 0) {
    // The harness requires a stable id on every delta, so a gateway that never
    // sends one gets a deterministic placeholder.
    entry.id = SYNTHETIC_TOOL_ID_PREFIX + String(entry.index)
    entry.synthetic = true
  }
  entry.pendingName += nameFragment
  entry.pendingArguments += argumentsFragment
  flushToolCall(entry, chunks)
}

/**
 * Emit the buffered fragments of one tool call.
 *
 * A tool-call block may not start before the model has named the function: the
 * shared assembler freezes a delta's block without waiting for a later name, so
 * an announced-but-unnamed call would assemble into an uncallable tool. Fragments
 * are therefore buffered until the name arrives, and the first delta then carries
 * the id, the name, and every argument fragment received so far.
 *
 * Every opened block is closed by `settle()`, so a call whose name arrives only
 * in the same event that opens it still emits the chunks the assembler needs.
 */
function flushToolCall(entry, chunks) {
  if (!entry.announced) {
    if (entry.pendingName.length === 0) return
    entry.announced = true
    entry.name = entry.pendingName
    entry.pendingName = ''
    const first = entry.pendingArguments
    entry.pendingArguments = ''
    entry.arguments = first
    chunks.push({ type: 'block-start', index: entry.index, blockType: 'tool-call' })
    chunks.push({
      type: 'tool-call-delta',
      index: entry.index,
      id: entry.id,
      name: entry.name,
      argumentsDelta: first,
    })
    return
  }
  const renamed = entry.pendingName.length > 0
  if (renamed) {
    entry.name += entry.pendingName
    entry.pendingName = ''
  }
  const idChanged = entry.pendingIdChange === true
  entry.pendingIdChange = false
  if (entry.pendingArguments.length === 0 && !renamed && !idChanged) return
  const delta = entry.pendingArguments
  entry.pendingArguments = ''
  entry.arguments += delta
  const chunk = { type: 'tool-call-delta', index: entry.index, id: entry.id, argumentsDelta: delta }
  if (renamed) chunk.name = entry.name
  chunks.push(chunk)
}

/** Record the terminal reason, or the refusal that replaces it. */
function acceptFinishReason(reason, state) {
  switch (reason) {
    case 'stop':
      state.finish = { kind: 'stop' }
      return
    case 'length':
      state.finish = { kind: 'max-tokens' }
      return
    case 'tool_calls':
    case 'function_call':
      state.finish = { kind: 'tool-calls' }
      return
    case 'content_filter':
      state.refusal = fail('CONTENT_REFUSED', 'chat completions was stopped by the provider content filter')
      return
    default:
      throw fail('MALFORMED_RESPONSE', 'chat completions reported an unknown finish reason: ' + sanitize(reason, ''))
  }
}

/**
 * Close every open block, then emit usage and the terminal finish.
 *
 * The harness contract requires `usage` before `finish` and nothing afterwards,
 * so a trailing usage-only event is held back until the stream settles.
 *
 * A gateway that sends `[DONE]` without ever setting `finish_reason` still
 * completed the response, so the reason is inferred: a stream that produced
 * tool calls ended in a tool-call turn, anything else in a normal stop. A
 * stream that ended without `[DONE]` AND without a reason was truncated, and
 * stays STREAM_CLOSED so a retry policy can see it.
 */
function* settle(state, accessToken) {
  // A call that never received a function name contributed no chunk at all, so
  // dropping it is invisible to the consumer and avoids an uncallable block.
  const blocks = state.blocks.filter(block => block.kind !== 'tool-call' || block.announced)
  if (state.finish === undefined && !state.sawDone) {
    // Truncated: report it before any block is closed, so a retry sees one
    // clean failure instead of a partially assembled turn.
    throw fail('STREAM_CLOSED', 'chat completions stream ended before a finish reason')
  }
  // A length finish truncates the arguments on purpose, so they are kept raw and
  // the shared assembler drops those tool calls; every other turn is validated.
  const validateArguments = state.finish === undefined || state.finish.kind !== 'max-tokens'
  for (const block of blocks) {
    if (block.kind === 'tool-call' && validateArguments) assertToolArguments(block, accessToken)
    yield { type: 'block-end', index: block.index, block: blockContent(block) }
  }
  if (state.refusal !== undefined) {
    // Tokens spent before a refusal are still billed.
    if (state.usage !== undefined) yield { type: 'usage', usage: state.usage }
    throw state.refusal
  }
  if (state.finish === undefined) {
    state.finish = blocks.some(block => block.kind === 'tool-call')
      ? { kind: 'tool-calls' }
      : { kind: 'stop' }
  }
  if (blocks.length === 0 && state.finish.kind === 'stop') {
    throw fail('EMPTY_RESPONSE', 'chat completions returned a completed response with no content')
  }
  if (state.finish.kind === 'tool-calls' && !blocks.some(block => block.kind === 'tool-call')) {
    // Every tool call was announced without a function name, so nothing the
    // harness can dispatch survived; the gateway violated the wire contract.
    throw fail('MALFORMED_RESPONSE', 'chat completions ended in a tool-call turn with no named tool call')
  }
  if (state.usage !== undefined) yield { type: 'usage', usage: state.usage }
  yield { type: 'finish', reason: state.finish }
}

/** Assemble the harness content block for one emitted stream block. */
function blockContent(block) {
  if (block.kind === 'text') return { type: 'text', text: block.text }
  if (block.kind === 'reasoning') return { type: 'reasoning', text: block.text }
  return { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments }
}

/**
 * Normalize and validate the arguments of every completed tool call.
 *
 * A call whose arguments are absent or blank becomes `{}`: the model asked for
 * a parameterless tool, and the harness requires one JSON object there rather
 * than an empty string. Truncated arguments under a max-tokens finish are
 * retained instead of validated, because the shared assembler drops tool calls
 * for that reason.
 *
 * The diagnostic names the tool and the problem but never repeats the argument
 * text, which is model output the caller did not author.
 */
function assertToolArguments(block, accessToken) {
  if (block.arguments.trim().length === 0) {
    block.arguments = '{}'
    return
  }
  let parsed
  try {
    parsed = JSON.parse(block.arguments)
  } catch (error) {
    throw fail('INVALID_TOOL_ARGUMENTS', 'chat completions tool call ' + quote(block.name)
      + ' has arguments that are not valid JSON')
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return
  throw fail('INVALID_TOOL_ARGUMENTS', 'chat completions tool call ' + quote(block.name)
    + ' has arguments that are not one JSON object')
}

/** Render a bounded, control-character-free name for a diagnostic. */
function quote(name) {
  const clean = sanitize(typeof name === 'string' ? name : '', '')
  return clean.length === 0 ? '(unnamed)' : '[' + clean + ']'
}

/** Map provider usage onto the harness disjoint token counts. */
function mapUsage(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const prompt = intField(raw, 'prompt_tokens')
  const completion = intField(raw, 'completion_tokens')
  const total = intField(raw, 'total_tokens')
  const promptDetails = isObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined
  const completionDetails = isObject(raw.completion_tokens_details) ? raw.completion_tokens_details : undefined
  const cached = promptDetails === undefined ? undefined : intField(promptDetails, 'cached_tokens')
  const reasoning = completionDetails === undefined ? undefined : intField(completionDetails, 'reasoning_tokens')
  if (prompt === undefined && completion === undefined && total === undefined) return undefined
  const cacheRead = cached === undefined ? 0 : cached
  const outputTokens = completion === undefined ? 0 : completion
  const inputTokens = Math.max(0, (prompt === undefined ? 0 : prompt) - cacheRead)
  const usage = { inputTokens, outputTokens }
  if (cacheRead > 0) usage.cacheReadTokens = cacheRead
  if (reasoning !== undefined && reasoning > 0) usage.reasoningTokens = reasoning
  usage.totalTokens = total === undefined ? inputTokens + cacheRead + outputTokens : total
  return usage
}

/** Read a non-negative safe integer field, or undefined when absent or invalid. */
function intField(source, key) {
  const value = source[key]
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** Whether a value is a non-null, non-array object. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// ---------------------------------------------------------------------------
// Failure classification and sanitization
// ---------------------------------------------------------------------------

/** Create one failure without touching `this`. */
function fail(code, message, details) {
  return new ChatCompletionsStreamError(message, code, details)
}

/** The failure for a callback-driven or caller-driven cancellation. */
function abortedFailure(cause) {
  return new ChatCompletionsStreamError('chat completions request aborted', 'ABORTED',
    cause === undefined ? undefined : { cause })
}

/** Throw when the caller has already cancelled. */
function throwIfAborted(signal) {
  if (signal === undefined || signal === null) return
  if (signal.aborted !== true) return
  throw abortedFailure(signal.reason)
}

/** Normalize anything thrown during streaming into one classified failure. */
function asStreamFailure(error, callerSignal, accessToken) {
  if (error instanceof ChatCompletionsStreamError) return error
  if (callerSignal !== undefined && callerSignal.aborted === true) return abortedFailure(error)
  return transportFailure(error, accessToken)
}

/**
 * Classify a transport throw: cancellation, deadline, or a generic failure.
 *
 * The message stays a fixed summary; the rendered throw, which may quote an
 * operating-system message or a resolved host, is kept only as `detail`.
 */
function transportFailure(error, accessToken) {
  const detail = describeThrown(error, accessToken, 0)
  const lowered = detail.toLowerCase()
  const timedOut = lowered.includes('timeout') || lowered.includes('timed out')
  const code = timedOut ? 'TIMEOUT' : 'TRANSPORT'
  const message = timedOut
    ? 'the chat completions request timed out'
    : 'the chat completions request failed before a response arrived'
  return new ChatCompletionsStreamError(message, code, {
    cause: error,
    ...(detail.length === 0 ? {} : { detail }),
  })
}

/** Render a thrown value and its cause chain, scrubbed and bounded. */
function describeThrown(error, accessToken, depth) {
  if (error === null || error === undefined || depth > MAX_CAUSE_DEPTH) return ''
  if (typeof error !== 'object') return sanitize(String(error), accessToken)
  const parts = []
  if (typeof error.name === 'string' && error.name.length > 0) parts.push(error.name)
  if (typeof error.message === 'string' && error.message.length > 0) parts.push(error.message)
  if (error.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
    const nested = describeThrown(error.cause, accessToken, depth + 1)
    if (nested.length > 0) parts.push(nested)
  }
  return sanitize(parts.join(': '), accessToken)
}

/**
 * Build the failure for an HTTP or in-band gateway error.
 *
 * The returned message is a fixed summary with allowlisted facts. The
 * gateway's own wording can quote conversation content and is discarded after
 * classification.
 *
 * @param {unknown} payload - parsed provider error envelope or plain error text.
 * @param {number | undefined} status - HTTP status, when the error preceded streaming.
 * @param {object | undefined} headers - response headers carrying request facts.
 * @param {string} accessToken - credential scrubbed from the retained text.
 * @param {string} stage - fixed label for where the failure was observed.
 */
function providerFailure(payload, status, headers, accessToken, stage) {
  const clean = sanitize(typeof payload === 'string' ? payload : errorDetailText(payload), accessToken)
  const code = classifyFailure(status, clean)
  const reportedRequestId = readRequestId(headers)
  const requestId = reportedRequestId !== undefined && /^[A-Za-z0-9_.:-]{1,128}$/.test(reportedRequestId)
    && !reportedRequestId.includes(accessToken) ? reportedRequestId : undefined
  const delay = readRetryAfterMs(headers)
  const diagnostic = providerDiagnostic(payload, stage, accessToken)
  return new ChatCompletionsStreamError(`${summaryFor(code, status)} (${diagnostic})`, code, {
    ...(status === undefined ? {} : { status }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(delay === undefined ? {} : { providerRetryAfterMs: delay }),
  })
}

// Match exact known values, not merely token-shaped strings: an arbitrary
// code or parameter might echo a tool name, user input, or credential.
const SAFE_ERROR_VALUES = {
  type: new Set(['invalid_request_error', 'authentication_error', 'rate_limit_error', 'server_error']),
  code: new Set(['invalid_request_error', 'invalid_token', 'invalid_parameter', 'unsupported_parameter',
    'unsupported_value', 'context_length_exceeded', 'insufficient_quota', 'rate_limit_exceeded']),
  param: new Set(['tools', 'tool_choice', 'reasoning_effort', 'temperature', 'stop', 'model',
    'messages', 'max_completion_tokens', 'stream', 'stream_options']),
}

function providerDiagnostic(payload, stage, accessToken) {
  const fields = [`stage=${stage}`, 'origin=unknown']
  const envelope = isObject(payload?.error) ? payload.error : payload
  if (isObject(envelope)) {
    for (const [field, allowed] of Object.entries(SAFE_ERROR_VALUES)) {
      const value = envelope[field]
      if (allowed.has(value) && !value.includes(accessToken)) fields.push(`provider.${field}=${value}`)
    }
  }
  return fields.join(', ')
}

/** The fixed, user-safe summary for one classified gateway failure. */
function summaryFor(code, status) {
  switch (code) {
    case 'AUTH':
      if (status === 403) return 'the AI gateway denied access; check the account and route permissions'
      return 'the AI gateway rejected the credentials for this request'
    case 'QUOTA':
      return 'the AI gateway reports that the account quota is exhausted'
    case 'RATE_LIMIT':
      return 'the AI gateway is rate limiting requests'
    case 'CONTEXT_WINDOW_EXCEEDED':
      return 'the request exceeds the model context window'
    case 'INVALID_REQUEST':
      return 'the Chat Completions route returned an invalid-request error'
    case 'SERVER':
      return 'the AI gateway failed while serving the request'
    default:
      return 'the AI gateway refused the request with HTTP ' + String(status)
  }
}

/** Map a gateway failure onto a provider-neutral routing code. */
function classifyFailure(status, detail) {
  const text = typeof detail === 'string' ? detail.toLowerCase() : ''
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 402 || isQuotaDetail(text)) return 'QUOTA'
  if (status === 429 || text.includes('rate limit') || text.includes('rate_limit')) return 'RATE_LIMIT'
  if (isContextOverflowDetail(text)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (status === 400 || status === 413 || status === 422) return 'INVALID_REQUEST'
  if (status !== undefined && status >= 500) return 'SERVER'
  if (status !== undefined) return 'HTTP_' + status
  return 'SERVER'
}

/** Terminal account exhaustion wording, as opposed to a transient rate limit. */
function isQuotaDetail(text) {
  return text.includes('insufficient quota')
    || text.includes('insufficient_quota')
    || text.includes('insufficient balance')
    || text.includes('insufficient credits')
    || text.includes('quota exceeded')
    || text.includes('quota exhausted')
    || text.includes('exceeded your current quota')
    || text.includes('usage limit exceeded')
    || text.includes('out of credits')
    || text.includes('credits exhausted')
    || text.includes('balance exhausted')
}

/** Wording the OpenAI-compatible providers use for an exceeded context window. */
function isContextOverflowDetail(text) {
  return text.includes('context_length_exceeded')
    || text.includes('context length exceeded')
    || text.includes('maximum context length')
    || text.includes('max context length')
    || text.includes('context window exceeded')
    || text.includes('exceeds the context window')
    || text.includes('too large for this model')
    || text.includes('too long for this model')
}

/**
 * Scrubbed projection of provider or transport text.
 *
 * The credential and any bearer-shaped token are replaced, control characters
 * are dropped, whitespace runs collapse to one space, and the result is bounded.
 * Nothing here echoes a request body.
 */
function sanitize(text, accessToken) {
  const raw = typeof text === 'string' ? text : String(text)
  let scrubbed = raw
  if (typeof accessToken === 'string' && accessToken.length > 0) {
    scrubbed = scrubbed.split(accessToken).join('[redacted]')
  }
  scrubbed = redactBearerTokens(scrubbed)
  let printable = ''
  for (let index = 0; index < scrubbed.length; index += 1) {
    const code = scrubbed.charCodeAt(index)
    if (code === 9 || code === 10 || code === 13) {
      printable += ' '
      continue
    }
    if (code < 32 || code === 127) continue
    printable += scrubbed.charAt(index)
  }
  const collapsed = printable.split(' ').filter(part => part.length > 0).join(' ')
  if (collapsed.length <= MAX_ERROR_DETAIL_CHARS) return collapsed
  return collapsed.slice(0, MAX_ERROR_DETAIL_CHARS - 3) + '...'
}

/** Replace every bearer-shaped credential with a fixed marker. */
function redactBearerTokens(text) {
  const lowered = text.toLowerCase()
  let out = ''
  let cursor = 0
  while (cursor < text.length) {
    const at = lowered.indexOf('bearer', cursor)
    if (at === -1) {
      out += text.slice(cursor)
      break
    }
    out += text.slice(cursor, at)
    let end = at + 'bearer'.length
    while (end < text.length && (text.charAt(end) === ' ' || text.charAt(end) === String.fromCharCode(9))) {
      end += 1
    }
    const start = end
    while (end < text.length && isTokenCharacter(text.charAt(end))) end += 1
    if (end > start) {
      out += 'Bearer [redacted]'
      cursor = end
    } else {
      out += text.slice(at, end)
      cursor = end
    }
  }
  return out
}

/** Characters that may continue a bearer credential in prose. */
function isTokenCharacter(character) {
  const code = character.charCodeAt(0)
  if (code >= 48 && code <= 57) return true
  if (code >= 65 && code <= 90) return true
  if (code >= 97 && code <= 122) return true
  return character === '.' || character === '_' || character === '~' || character === '+'
    || character === '/' || character === '=' || character === '-'
}

/** Flatten the provider error envelope into one line, without unrelated fields. */
function errorDetailText(raw) {
  if (raw === null || typeof raw !== 'object') return ''
  if (typeof raw.error === 'string' && raw.error.length > 0) return raw.error
  const envelope = isObject(raw.error) ? raw.error : raw
  const parts = []
  for (const key of ['type', 'code', 'message']) {
    const value = envelope[key]
    if (typeof value === 'string' && value.length > 0) parts.push(value)
  }
  return parts.join(' ')
}

/** Read one header from a Headers instance or a plain lowercase-keyed object. */
function readHeader(headers, name) {
  if (headers === null || headers === undefined) return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }
  const direct = headers[name]
  if (typeof direct === 'string' && direct.length > 0) return direct
  return undefined
}

/** The gateway-issued request identifier, when the response carried one. */
function readRequestId(headers) {
  for (const name of ['x-request-id', 'apim-request-id', 'x-ms-request-id', 'request-id']) {
    const value = readHeader(headers, name)
    if (value !== undefined) return value
  }
  return undefined
}

/** The gateway-requested retry delay in milliseconds, when the response named one. */
function readRetryAfterMs(headers) {
  const milliseconds = readHeader(headers, 'retry-after-ms')
  if (milliseconds !== undefined) {
    const parsed = Number.parseFloat(milliseconds)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  const retryAfter = readHeader(headers, 'retry-after')
  if (retryAfter === undefined) return undefined
  const seconds = Number.parseFloat(retryAfter)
  const delay = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000
  return Number.isFinite(delay) && delay > 0 ? delay : undefined
}
