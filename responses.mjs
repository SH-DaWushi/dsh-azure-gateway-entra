/** Azure AI Gateway Responses transport. DSH owns history; the gateway stores no response for replay. */
import { createHash } from 'node:crypto'
import { modelEndpoint } from './connections.mjs'
import { ChatCompletionsStreamError, imageDataUrl } from './stream.mjs'

const REPLAY_KIND = 'azure-gateway-responses-v1'
const MAX_ERROR_BYTES = 64 * 1024
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && value.trim().length > 0
const uint = value => Number.isSafeInteger(value) && value >= 0
const localFailures = new WeakSet()
function failure(code, message, facts) {
  const error = new ChatCompletionsStreamError(message, code, facts)
  localFailures.add(error)
  return error
}
const aborted = () => failure('ABORTED', 'the Responses request was cancelled')
const malformed = message => failure('MALFORMED_RESPONSE', message)

/** Validate controls before the adapter does any credential work. */
export function assertResponsesCapabilities(options, capability) {
  if (!isObject(options)) throw failure('INVALID_REQUEST', 'the Responses request needs generate options')
  if (capability !== undefined && (!isObject(capability)
    || (capability.apiStyle !== undefined && capability.apiStyle !== 'responses'))) {
    throw failure('INVALID_CONFIG', 'the configured model does not use the Responses API')
  }
  if (options.tools !== undefined && !Array.isArray(options.tools)) {
    throw failure('INVALID_REQUEST', 'Responses tools must be an array')
  }
  if (capability?.toolSupport === 'unsupported' && options.tools?.length > 0) {
    throw failure('INVALID_CONFIG', 'the configured model does not support function tools with the Responses API')
  }
  if (options.temperature !== undefined) {
    if (capability?.temperatureSupport !== true) {
      throw failure('INVALID_CONFIG', 'the configured model is not verified to accept temperature with the Responses API')
    }
    if (!Number.isFinite(options.temperature) || options.temperature < 0 || options.temperature > 2) {
      throw failure('INVALID_REQUEST', 'Responses temperature must be between 0 and 2')
    }
  }
  if (options.stop !== undefined && !(Array.isArray(options.stop) && options.stop.length === 0)) {
    throw failure('INVALID_CONFIG', 'the Responses API does not support stop sequences; remove stop')
  }
  selectEffort(options, capability)
}

function selectEffort(options, capability) {
  const legacy = capability?.reasoningEffort
  const efforts = capability?.reasoningEfforts ?? (legacy === undefined ? [] : [legacy])
  const configuredDefault = capability?.defaultReasoningEffort ?? legacy
  if (!Array.isArray(efforts) || efforts.some(value => !nonempty(value))
    || (configuredDefault !== undefined && !efforts.includes(configuredDefault))) {
    throw failure('INVALID_CONFIG', 'the configured Responses reasoning efforts or default are invalid')
  }
  if (options.reasoningEffort !== undefined && !efforts.includes(options.reasoningEffort)) {
    throw failure('INVALID_CONFIG', 'the requested reasoning effort is not configured for this Responses model')
  }
  return options.reasoningEffort ?? configuredDefault
}

/** Resolve a clean Azure Gateway operation URL string or its `/v1` base. */
export function responsesUrl(endpoint) {
  try {
    if (typeof endpoint === 'string' && /\/models\/openai\/v1(?:\/responses)?\/?$/.test(endpoint)) {
      // Validate the raw URL before WHATWG URL canonicalizes ports, whitespace,
      // paths, and delimiters. Keep the same Azure hostname policy as the adapter.
      return new URL(modelEndpoint({ endpoint }, { apiStyle: 'responses' }))
    }
  } catch {
    // A malformed endpoint may include credentials. Keep only fixed wording.
  }
  throw failure('INVALID_CONFIG', 'the Responses endpoint must be a clean HTTPS Azure AI Gateway Responses operation or v1 base without ports, credentials, query or fragment')
}

/**
 * Prepare synchronously and send exactly one streaming POST when iterated.
 * `wireModel` is the gateway alias if different from DSH's `options.model`.
 * `replayScope` is a stable opaque credential configuration key (e.g. tenant and
 * client IDs), never a token. Without it, encrypted reasoning is not replayed or saved.
 */
export function streamResponses(request) {
  if (!isObject(request)) throw failure('INVALID_CONFIG', 'the Responses request must be an object')
  const { endpoint, accessToken, options, modelCapabilities, attributionHeaders, replayScope, fetchImpl = globalThis.fetch } = request
  assertResponsesCapabilities(options, modelCapabilities)
  if (!nonempty(accessToken)) throw failure('MISSING_CREDENTIAL', 'the Responses request needs an access token')
  if (typeof fetchImpl !== 'function') throw failure('INVALID_CONFIG', 'the Responses request needs a fetch implementation')
  const url = responsesUrl(endpoint).href
  const wireModel = request.wireModel ?? options.model
  if (!nonempty(options.model) || !nonempty(wireModel)) {
    throw failure('INVALID_REQUEST', 'the Responses request needs a model id and gateway alias')
  }
  if (replayScope !== undefined && !nonempty(replayScope)) {
    throw failure('INVALID_CONFIG', 'the Responses replay scope must be a non-empty string')
  }
  // Scope replay to both configured deployment and credentials across reloads.
  // Do not persist or transmit the credential configuration itself.
  const routeKey = replayScope === undefined ? undefined
    : createHash('sha256').update(JSON.stringify([url, wireModel, replayScope])).digest('hex')
  const historicalCalls = new Set()
  const input = buildInput(options, routeKey, historicalCalls)
  if (!input.length) {
    throw failure('INVALID_REQUEST', 'the Responses request needs at least one input item')
  }
  const body = { model: wireModel, input, stream: true, store: false, include: ['reasoning.encrypted_content'] }
  const effort = selectEffort(options, modelCapabilities)
  if (effort !== undefined) body.reasoning = { effort }
  if (options.temperature !== undefined) body.temperature = options.temperature
  if (options.maxTokens !== undefined) {
    if (!uint(options.maxTokens) || options.maxTokens === 0) {
      throw failure('INVALID_REQUEST', 'Responses maxTokens must be a positive integer')
    }
    body.max_output_tokens = options.maxTokens
  }
  if (options.tools?.length > 0) {
    body.tools = options.tools.map(tool => {
      if (!nonempty(tool?.name)) throw failure('INVALID_REQUEST', 'a Responses tool is missing its name')
      return { type: 'function', name: tool.name, description: typeof tool.description === 'string' ? tool.description : '',
        parameters: isObject(tool.parameters) ? tool.parameters : { type: 'object', properties: {} }, strict: false }
    })
  }
  let headers, bodyJson, callerSignal
  try {
    const signals = [options.signal, request.signal].filter(value => value != null)
    callerSignal = signals.length > 0 ? AbortSignal.any(signals) : undefined
    const baseHeaders = new Headers()
    // App attribution can add metadata, not override routing, credentials or wire semantics.
    const blocked = new Set(['authorization', 'proxy-authorization', 'api-key', 'host', 'cookie', 'content-length', 'transfer-encoding'])
    for (const [name, value] of Object.entries(attributionHeaders ?? {})) {
      if (typeof value === 'string' && !blocked.has(name.toLowerCase())) baseHeaders.set(name, value)
    }
    baseHeaders.set('authorization', 'Bearer ' + accessToken)
    baseHeaders.set('accept', 'text/event-stream')
    baseHeaders.set('content-type', 'application/json')
    headers = Object.fromEntries(baseHeaders)
    bodyJson = JSON.stringify(body)
  } catch {
    throw failure('INVALID_REQUEST', 'the Responses request has invalid headers, signal or JSON input')
  }
  return run({ url, headers, bodyJson, fetchImpl, callerSignal, accessToken, routeKey, historicalCalls })
}

function buildInput(options, routeKey, historicalCalls) {
  const input = []
  if (nonempty(options.system)) input.push({ type: 'message', role: 'system', content: options.system })
  if (options.messages !== undefined && !Array.isArray(options.messages)) {
    throw failure('INVALID_REQUEST', 'Responses messages must be an array')
  }
  for (const message of options.messages ?? []) {
    const role = message?.role
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) {
      throw failure('UNSUPPORTED_CONTENT', 'the Responses API cannot represent a message role in this request')
    }
    const content = message.content ?? []
    if (!Array.isArray(content)) throw failure('INVALID_REQUEST', 'Responses message content must be an array')
    for (const block of content) {
      if (block?.type === 'image') {
        if (role !== 'user' && role !== 'tool') {
          throw failure('UNSUPPORTED_CONTENT', `the Responses API cannot represent an image in a ${role} message`)
        }
      } else if (!['text', 'reasoning', 'tool-call', 'tool-addition', 'tool-removal'].includes(block?.type)) {
        throw failure('UNSUPPORTED_CONTENT', 'the Responses transport accepts only text, images, and function-tool history')
      }
    }
    if (role === 'assistant') {
      const replay = matchingReplay(message, options, routeKey, content.length)
      const pending = [...(replay?.response.reasoningItems ?? [])]
      // DSH assembles blocks in arrival order. Restore native item order when
      // replaying opaque reasoning after interleaved text and tool deltas.
      const entries = [...content.entries()]
      if (replay) entries.sort(([a], [b]) => replay.blocks[a] - replay.blocks[b])
      for (const [index, block] of entries) {
        while (pending.length > 0 && pending[0].outputIndex < replay.blocks[index]) {
          input.push(toWireReasoning(pending.shift()))
        }
        if (block.type === 'text' && nonempty(block.text)) {
          input.push({ type: 'message', role, content: block.text })
        } else if (block.type === 'tool-call') {
          if (!nonempty(block.id) || !nonempty(block.name)) {
            throw failure('INVALID_REQUEST', 'a Responses history tool call is missing its call id or name')
          }
          historicalCalls.add(block.id)
          input.push({ type: 'function_call', call_id: block.id, name: block.name,
            arguments: nonempty(block.arguments) ? block.arguments : '{}' })
        }
      }
      for (const item of pending) input.push(toWireReasoning(item))
      continue
    }
    const parts = inputContent(content)
    if (role === 'tool') {
      const callId = message.toolCallId ?? message.source?.callId
      if (!nonempty(callId)) throw failure('INVALID_REQUEST', 'a Responses tool result is missing its call id')
      input.push({ type: 'function_call_output', call_id: callId, output: parts })
    } else if (parts.length > 0) {
      input.push({ type: 'message', role, content: parts })
    }
  }
  return input
}

function inputContent(content) {
  if (!content.some(block => block.type === 'image')) {
    return content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
  }
  const parts = []
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push({ type: 'input_text', text: block.text })
    } else if (block.type === 'image') {
      parts.push({ type: 'input_image', detail: 'auto', image_url: imageDataUrl(block) })
    }
  }
  return parts
}

function matchingReplay(message, options, routeKey, blockCount) {
  const { source } = message
  if (routeKey === undefined || source?.kind !== 'model' || !nonempty(options.provider)
    || source.provider !== options.provider || source.model !== options.model) return
  const replay = source.replayState
  const data = replay?.response
  if (data?.kind !== REPLAY_KIND || data.routeKey !== routeKey || !Array.isArray(data.reasoningItems)
    || !Array.isArray(replay.blocks) || replay.blocks.length !== blockCount || !replay.blocks.every(uint)
    || !data.reasoningItems.every(item => uint(item?.outputIndex) && isReasoningItem(item))) return
  return replay
}

const isReasoningItem = item => typeof item?.id === 'string' && /^rs_[A-Za-z0-9_-]+$/.test(item.id)
  && nonempty(item.encrypted_content)
const toWireReasoning = ({ id, encrypted_content }) => ({ type: 'reasoning', id, encrypted_content, summary: [] })

async function* run(prepared) {
  const consumer = new AbortController()
  const signal = prepared.callerSignal ? AbortSignal.any([prepared.callerSignal, consumer.signal]) : consumer.signal
  const state = { outputs: new Map(), blocks: [], callIds: new Set(prepared.historicalCalls), refused: false }
  try {
    if (signal.aborted) throw aborted()
    let response
    try {
      response = await waitFor(prepared.fetchImpl(prepared.url, { method: 'POST', headers: prepared.headers,
        body: prepared.bodyJson, redirect: 'error', signal }), signal)
    } catch (error) {
      if (signal.aborted) throw aborted()
      throw transportFailure(error)
    }
    if (!Number.isInteger(response?.status) || response.status < 100 || response.status > 599) {
      throw malformed('the Responses transport did not return an HTTP response')
    }
    if (response.redirected || (response.url && new URL(response.url).origin !== new URL(prepared.url).origin)) {
      abandon(response.body)
      throw failure('TRANSPORT', 'the Responses transport refused a redirected response')
    }
    const status = response.status < 200 || response.status >= 300 ? response.status : undefined
    const type = header(response.headers, 'content-type')
    if (status !== undefined || type?.toLowerCase().includes('json')) {
      const payload = await readErrorBody(response.body, signal)
      if (status !== undefined || payload?.error != null) throw providerFailure(payload?.error ?? payload, status, response.headers)
      throw malformed('the Responses endpoint returned JSON instead of an event stream')
    }
    if (!response.body?.getReader) throw malformed('the Responses endpoint returned no readable stream')
    for await (const frame of readSse(response.body, signal)) {
      if (signal.aborted) throw aborted()
      const payload = frame.data.trim()
      if (!payload) continue
      if (payload === '[DONE]') break // A sentinel is not a Responses terminal event.
      const event = parseEvent(frame)
      const chunks = []
      const terminal = acceptEvent(event, state, chunks, prepared)
      for (const chunk of chunks) {
        if (signal.aborted) throw aborted()
        yield chunk
      }
      if (terminal !== undefined) {
        const usage = mapUsage(event.response?.usage)
        if (usage) yield { type: 'usage', usage }
        if (signal.aborted) throw aborted()
        if (terminal instanceof Error) throw terminal
        const replayState = terminal.kind === 'max-tokens' || prepared.routeKey === undefined
          ? undefined : makeReplayState(state, prepared.routeKey)
        yield { type: 'finish', reason: terminal, ...(replayState ? { replayState } : {}) }
        return
      }
    }
    throw failure('STREAM_CLOSED', 'the Responses stream ended before a terminal event')
  } catch (error) {
    if (signal.aborted) throw aborted()
    if (localFailures.has(error)) throw error
    throw transportFailure(error)
  } finally {
    consumer.abort()
  }
}

function transportFailure(error) {
  if (error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT' || error?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT') {
    return failure('TIMEOUT', 'the Responses request timed out')
  }
  return failure('TRANSPORT', 'the Responses request failed during transport')
}

function header(headers, name) {
  return typeof headers?.get === 'function' ? headers.get(name) ?? undefined : headers?.[name]
}

function providerFailure(error, status, headers) {
  const types = [error?.code, error?.type].map(value => typeof value === 'string' ? value.toLowerCase() : '')
  const has = (...values) => types.some(value => values.includes(value))
  const [code, message] = (() => {
    if (status === 401 || status === 403 || has('forbidden', 'authentication_error', 'invalid_token')) return ['AUTH', 'the gateway denied the Responses request']
    if (status === 402 || has('insufficient_quota', 'quota_exceeded')) return ['QUOTA', 'the gateway reports exhausted quota']
    if (status === 429 || has('rate_limit_exceeded', 'rate_limit_error', 'too_many_requests', 'no_capacity')) return ['RATE_LIMIT', 'the gateway is rate limiting Responses requests']
    if (has('context_length_exceeded', 'context_window_exceeded')) return ['CONTEXT_WINDOW_EXCEEDED', 'the Responses request exceeds the model context window']
    if (has('content_filter', 'content_policy_violation')) return ['CONTENT_REFUSED', 'the gateway blocked the Responses request']
    if ([400, 413, 422].includes(status) || has('invalid_request_error', 'invalid_prompt', 'user_error')) return ['INVALID_REQUEST', 'the gateway rejected the Responses request as invalid']
    if (status === undefined || status >= 500) return ['SERVER', 'the gateway failed to serve the Responses request']
    return [`HTTP_${status}`, `the gateway refused the Responses request with HTTP ${status}`]
  })()
  const retryAfter = header(headers, 'retry-after')
  const fromSeconds = Number(retryAfter)
  const providerRetryAfterMs = Number(header(headers, 'retry-after-ms'))
    || (Number.isFinite(fromSeconds) ? fromSeconds * 1000 : Date.parse(retryAfter) - Date.now())
  return failure(code, message, { ...(status === undefined ? {} : { status }),
    ...(Number.isFinite(providerRetryAfterMs) && providerRetryAfterMs > 0 ? { providerRetryAfterMs } : {}) })
}

async function readErrorBody(body, signal) {
  if (!body?.getReader) return
  const reader = body.getReader(), decoder = new TextDecoder()
  let text = '', remaining = MAX_ERROR_BYTES
  try {
    while (remaining > 0) {
      const { done, value } = await waitFor(reader.read(), signal)
      if (done) break
      text += decoder.decode(value.subarray(0, remaining), { stream: true })
      remaining -= value.byteLength
    }
    return JSON.parse(text + decoder.decode())
  } catch {
    if (signal.aborted) throw aborted()
  } finally {
    abandon(reader)
    reader.releaseLock()
  }
}

/** Do not wait for a cancellation hook that never settles. */
function abandon(stream) {
  try { Promise.resolve(stream?.cancel()).catch(() => {}) } catch { /* already closed */ }
}

function waitFor(operation, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => {
      signal.removeEventListener('abort', stop)
      reject(aborted())
    }
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    Promise.resolve(operation).then(value => {
      signal.removeEventListener('abort', stop)
      resolve(value)
    }, error => {
      signal.removeEventListener('abort', stop)
      reject(error)
    })
  })
}

/** SSE `event` + multiline `data` framing, with UTF-8 decoding across network reads. */
async function* readSse(body, signal) {
  const reader = body.getReader(), decoder = new TextDecoder()
  let buffer = '', data = [], event, skipLf = false
  const onLine = line => {
    if (line === '') {
      const frame = data.length ? { event, data: data.join('\n') } : undefined
      data = []
      event = undefined
      return frame
    }
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'data') data.push(value)
    if (field === 'event') event = value
  }
  try {
    while (true) {
      const { done, value } = await waitFor(reader.read(), signal)
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true })
      if (text.length) {
        buffer += skipLf && text.startsWith('\n') ? text.slice(1) : text
        skipLf = false
      }
      let start = 0
      for (let index = 0; index < buffer.length; index += 1) {
        const end = buffer[index]
        if (end !== '\r' && end !== '\n') continue
        const frame = onLine(buffer.slice(start, index))
        if (end === '\r') {
          if (buffer[index + 1] === '\n') index += 1
          else if (index + 1 === buffer.length) skipLf = true
        }
        start = index + 1
        if (frame) yield frame
      }
      buffer = buffer.slice(start)
      if (done) return
    }
  } finally {
    abandon(reader)
    reader.releaseLock()
  }
}

function parseEvent(frame) {
  let event
  try { event = JSON.parse(frame.data) } catch { throw malformed('the Responses stream carried invalid JSON') }
  if (!isObject(event) || !nonempty(event.type ?? frame.event)
    || (frame.event && frame.event !== 'message' && event.type !== undefined && frame.event !== event.type)) {
    throw malformed('the Responses stream carried an invalid event type')
  }
  return { ...event, type: event.type ?? frame.event }
}

function acceptEvent(event, state, chunks, prepared) {
  switch (event.type) {
    case 'response.output_item.added':
    case 'response.output_item.done':
      acceptItem(state, chunks, event.output_index, event.item, event.type.endsWith('.done'), prepared.accessToken)
      return
    case 'response.content_part.added':
    case 'response.content_part.done': {
      const item = getOutput(state, event.output_index, 'message', event.item_id)
      acceptPart(state, chunks, item, event.content_index, event.part, event.type.endsWith('.done'))
      return
    }
    case 'response.output_text.delta':
    case 'response.output_text.done': {
      const item = getOutput(state, event.output_index, 'message', event.item_id)
      const final = event.type.endsWith('.done')
      acceptText(state, chunks, item, event.content_index, final ? event.text : event.delta, final)
      return
    }
    case 'response.function_call_arguments.delta':
    case 'response.function_call_arguments.done': {
      const item = getOutput(state, event.output_index, 'function_call', event.item_id)
      const final = event.type.endsWith('.done')
      if (!item.tool) throw malformed('the Responses stream sent arguments before the function call')
      appendTool(chunks, item.tool, final ? event.arguments : event.delta, final)
      return
    }
    case 'response.refusal.delta':
    case 'response.refusal.done':
      state.refused = true
      return
    case 'response.cancelled':
    case 'response.canceled':
      return aborted()
    case 'error':
    case 'response.error':
    case 'response.failed':
      if (event.response?.status === 'cancelled') return aborted()
      return providerFailure(event.response?.error ?? event.error ?? event)
    case 'response.completed':
    case 'response.incomplete':
      return settle(event, state, chunks, prepared.accessToken)
    default:
      // Includes reasoning text/summary events. They are neither logged nor replayed.
      return
  }
}

function getOutput(state, outputIndex, kind, id) {
  if (!uint(outputIndex)) throw malformed('the Responses stream carried an invalid output index')
  let item = state.outputs.get(outputIndex)
  if (!item) {
    item = { outputIndex, kind, id, parts: new Map() }
    state.outputs.set(outputIndex, item)
  }
  if (item.kind !== kind || (item.id !== undefined && id !== undefined && item.id !== id)) {
    throw malformed('the Responses stream changed the identity of an output item')
  }
  item.id ??= id
  return item
}

function acceptItem(state, chunks, index, raw, final, accessToken) {
  if (!nonempty(raw?.type)) throw malformed('the Responses stream carried an invalid output item')
  const item = getOutput(state, index, raw.type, raw.id)
  if (raw.type === 'message') {
    if (Array.isArray(raw.content)) raw.content.forEach((part, n) => acceptPart(state, chunks, item, n, part, final))
  } else if (raw.type === 'function_call') {
    if (!nonempty(raw.call_id) || !nonempty(raw.name)) {
      throw malformed('the Responses stream carried a function call without its call id or name')
    }
    if (!item.tool) {
      if (state.callIds.has(raw.call_id)) throw malformed('the Responses stream repeated a function call id')
      state.callIds.add(raw.call_id)
      item.tool = newBlock(state, chunks, item, 'tool-call', { id: raw.call_id, name: raw.name, arguments: '' })
      chunks.push({ type: 'tool-call-delta', index: item.tool.index, id: raw.call_id, name: raw.name, argumentsDelta: '' })
    }
    if (item.tool.id !== raw.call_id || item.tool.name !== raw.name) {
      throw malformed('the Responses stream changed a function call id or name')
    }
    if (raw.arguments !== undefined) appendTool(chunks, item.tool, raw.arguments, final)
    if (final) item.tool.status = raw.status ?? item.tool.status
  } else if (final && raw.type === 'reasoning' && isReasoningItem(raw) && !raw.id.includes(accessToken)
    && !raw.encrypted_content.includes(accessToken)) {
    item.reasoning = { outputIndex: index, id: raw.id, encrypted_content: raw.encrypted_content }
  }
}

function acceptPart(state, chunks, item, index, part, final) {
  if (part?.type === 'output_text') acceptText(state, chunks, item, index, part.text, final)
  if (part?.type === 'refusal') state.refused = true
}

function newBlock(state, chunks, item, type, fields) {
  const block = { type, outputIndex: item.outputIndex, index: state.blocks.length, ...fields }
  state.blocks.push(block)
  chunks.push({ type: 'block-start', index: block.index, blockType: type })
  return block
}

function fragment(previous, value, final) {
  if (typeof value !== 'string' || (final && !value.startsWith(previous))) {
    throw malformed('the Responses stream provided an invalid or inconsistent content fragment')
  }
  return final ? value.slice(previous.length) : value
}

function acceptText(state, chunks, item, index, value, final) {
  if (!uint(index)) throw malformed('the Responses stream carried an invalid content index')
  let block = item.parts.get(index)
  const delta = fragment(block?.text ?? '', value, final)
  if (!delta) return
  if (!block) {
    block = newBlock(state, chunks, item, 'text', { text: '' })
    item.parts.set(index, block)
  }
  block.text += delta
  chunks.push({ type: 'text-delta', index: block.index, text: delta })
}

function appendTool(chunks, block, value, final) {
  const delta = fragment(block.arguments, value, final)
  if (!delta) return
  block.arguments += delta
  chunks.push({ type: 'tool-call-delta', index: block.index, id: block.id, argumentsDelta: delta })
}

function settle(event, state, chunks, accessToken) {
  const response = event.response
  if (!isObject(response)) throw malformed('the Responses terminal event is missing its response')
  if (response.status === 'cancelled') return aborted()
  if (response.error != null) return providerFailure(response.error)
  const incomplete = event.type === 'response.incomplete'
  const expectedStatus = incomplete ? 'incomplete' : 'completed'
  if (response.status !== undefined && response.status !== expectedStatus) {
    throw malformed('the Responses terminal event conflicts with its response status')
  }
  if (Array.isArray(response.content_filters) && response.content_filters.some(filter => filter?.blocked === true)) {
    return failure('CONTENT_REFUSED', 'the gateway blocked the Responses request')
  }
  if (incomplete && response.incomplete_details?.reason !== 'max_output_tokens') {
    return response.incomplete_details?.reason === 'content_filter'
      ? failure('CONTENT_REFUSED', 'the gateway blocked the Responses request')
      : malformed('the Responses stream ended with an unknown incomplete reason')
  }
  if (Array.isArray(response.output)) response.output.forEach((item, i) => acceptItem(state, chunks, i, item, true, accessToken))
  if (state.refused) return failure('CONTENT_REFUSED', 'the model refused the Responses request')
  let hasTools = false
  for (const block of state.blocks) {
    const { type, index } = block
    if (type === 'text') {
      chunks.push({ type: 'block-end', index, block: { type, text: block.text } })
    } else if (!incomplete) {
      if (block.status !== undefined && block.status !== 'completed') {
        throw malformed('a completed Responses stream carried an incomplete function call')
      }
      const args = block.arguments.trim().length > 0 ? block.arguments : '{}'
      let parsed
      try { parsed = JSON.parse(args) } catch { /* validated below */ }
      if (!isObject(parsed)) throw failure('INVALID_TOOL_ARGUMENTS', 'a Responses function call did not contain a JSON object')
      hasTools = true
      chunks.push({ type: 'block-end', index, block: { type, id: block.id, name: block.name, arguments: args } })
    }
  }
  if (incomplete) return { kind: 'max-tokens' }
  if (state.blocks.length === 0) return failure('EMPTY_RESPONSE', 'the completed Responses stream contained no usable output')
  return { kind: hasTools ? 'tool-calls' : 'stop' }
}

function makeReplayState(state, routeKey) {
  const reasoningItems = [...state.outputs.values()].filter(item => item.reasoning)
    .sort((a, b) => a.outputIndex - b.outputIndex).map(item => item.reasoning)
  return reasoningItems.length > 0 ? { response: { kind: REPLAY_KIND, routeKey, reasoningItems },
    blocks: state.blocks.map(block => block.outputIndex) } : undefined
}

function mapUsage(raw) {
  const input = raw?.input_tokens, output = raw?.output_tokens
  if (!uint(input) || !uint(output)) return
  const cached = raw.input_tokens_details?.cached_tokens
  const cacheRead = uint(cached) && cached <= input ? cached : 0
  const reasoning = raw.output_tokens_details?.reasoning_tokens
  const total = input + output
  return { inputTokens: input - cacheRead, outputTokens: output,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(uint(reasoning) && reasoning > 0 && reasoning <= output ? { reasoningTokens: reasoning } : {}),
    ...(uint(total) && (raw.total_tokens === undefined || raw.total_tokens === total) ? { totalTokens: total } : {}) }
}
