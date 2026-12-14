/**
 * Optional at-rest persistence for the refresh token of one Azure AI Gateway connection.
 *
 * The token never leaves the Host process in readable form on any other path: this module talks to
 * Electron Main over the private child-process IPC channel, Main encrypts with the platform facility
 * (Windows DPAPI through Electron `safeStorage`, current user), and the resulting record is written
 * outside the Host's own data. The renderer, the Web RPC surface, argv, and the environment never carry
 * the value, and nothing here writes plaintext to disk.
 *
 * `enabled: false` — the default, and the state while the user has not opted in — makes every operation a
 * no-op: no IPC message is sent and no file is touched, so the plugin behaves exactly as it did before.
 *
 * Failures are {@link EntraSecretStoreError} with a stable `code`, and every path fails closed: a record
 * that cannot be decrypted, verified, or bound to this connection is deleted rather than trusted.
 */

import { createHash, randomBytes } from "node:crypto"

/** Message type of the Host-to-Main exchange; Main claims exactly this type on its side. */
const MESSAGE_TYPE = "entra-secret"
/**
 * Capability flag Main sets on the environment of the Host whose shell owns the exchange. It carries no
 * secret. A Host that cannot see it must never send: a shell without the channel kills the child process
 * for an unrecognized message type, so probing blindly would break an older Desktop.
 */
export const SECRET_IPC_ENV = "DSH_NATIVE_AUTH_ENTRA_SECRET_IPC"
/** One request must be answered within this time; a slower Main is treated as unavailable. */
const REQUEST_TIMEOUT_MS = 10_000
/** Correlation token length in hex characters, fixed so a reply's identity is unambiguous. */
const CORRELATION_HEX = 32
const BINDING_PATTERN = /^[a-f0-9]{64}$/
const REFRESH_TOKEN_PATTERN = /^[\x21-\x7e]+$/
const MAX_REFRESH_TOKEN_LENGTH = 8192

/**
 * Classified failure of a secret-store operation.
 *
 * `unavailable` — platform encryption is off, so nothing may be stored.
 * `transport` — Main could not be reached or did not answer this request.
 * `denied` — Main refused the operation (for example a failed write or removal).
 * `corrupt` — Main deleted a record it could not verify.
 * `invalid` — the caller supplied data the store refuses.
 */
export class EntraSecretStoreError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message)
    this.name = "EntraSecretStoreError"
    this.code = code
  }
}

/**
 * Fingerprint of everything that identifies one stored grant. A record whose fingerprint differs is not
 * this connection's grant, so a recycled connection id, a changed tenant, app id, endpoint, or expected
 * account can never read or overwrite another grant. The identifiers themselves are not recoverable from
 * the digest, so nothing readable is written beside the ciphertext.
 *
 * @param {{ id: string, tenantId?: string, clientId?: string, endpoint?: string, expectedUsername?: string }} connection
 * @returns {string} 64 hex characters.
 */
export function connectionBinding(connection) {
  const fields = [
    String(connection.id ?? ""),
    String(connection.tenantId ?? "").toLowerCase(),
    String(connection.clientId ?? ""),
    String(connection.endpoint ?? ""),
    String(connection.expectedUsername ?? "").toLowerCase(),
  ]
  return createHash("sha256").update(JSON.stringify(["entra-refresh-token", 1, ...fields]), "utf8").digest("hex")
}

/** A fresh correlation token for one IPC exchange. */
function correlation() {
  return randomBytes(CORRELATION_HEX / 2).toString("hex")
}

/**
 * Build the Host-to-Main transport over the private child-process channel. Absent on a Host that has no
 * parent channel; callers treat that as `transport` unavailability rather than falling back to disk.
 *
 * The `message` listener exists only while at least one request is pending, so repeated capability probes and
 * management snapshots cannot accumulate listeners on the Host process. {@link dispose} rejects everything
 * still pending and detaches; it is idempotent.
 *
 * @param {object} [runtime] - injectable channel for tests; defaults to the process IPC channel.
 * @returns {{ available: boolean, request: (payload: object) => Promise<object>, dispose: () => void }}
 */
export function createProcessTransport(runtime = process) {
  const pending = new Map()
  const canSend = runtime.connected === true && runtime.env?.[SECRET_IPC_ENV] === "1"
    && typeof runtime.send === "function" && typeof runtime.on === "function"
  let listening = false
  let disposed = false
  const onDisconnect = () => { dispose(new EntraSecretStoreError("transport", "The desktop channel disconnected.")) }
  /** Accept only a reply that echoes this request's correlation token. */
  const onMessage = (message) => {
    if (!message || typeof message !== "object" || message.type !== MESSAGE_TYPE) return
    const entry = pending.get(message.requestId)
    if (!entry) return
    pending.delete(message.requestId)
    if (pending.size === 0) detach()
    entry.settle.resolve(message)
  }
  const attach = () => {
    if (listening || !canSend) return
    listening = true
    runtime.on("message", onMessage)
    runtime.on?.("disconnect", onDisconnect)
  }
  const detach = () => {
    if (!listening) return
    listening = false
    runtime.off?.("message", onMessage)
    runtime.off?.("disconnect", onDisconnect)
  }
  /**
   * Stop using this transport: reject every pending request and release the listeners.
   * @param {Error} [reason] - rejection for still-pending requests.
   */
  function dispose(reason = new EntraSecretStoreError("transport", "The desktop channel is closed.")) {
    if (disposed) return
    disposed = true
    detach()
    for (const entry of pending.values()) entry.settle.reject(reason)
    pending.clear()
  }
  return {
    available: canSend,
    get listening() { return listening },
    request(payload) {
      if (!canSend || disposed) return Promise.reject(new EntraSecretStoreError("transport", "The desktop channel is unavailable."))
      const requestId = correlation()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId)
          if (pending.size === 0) detach()
          reject(new EntraSecretStoreError("transport", "The desktop channel did not answer in time."))
        }, REQUEST_TIMEOUT_MS)
        // Unref keeps a pending request from holding the Host process open during shutdown.
        if (typeof timer.unref === "function") timer.unref()
        attach()
        pending.set(requestId, { settle: {
          resolve(value) { clearTimeout(timer); resolve(value) },
          reject(error) { clearTimeout(timer); reject(error) },
        } })
        try {
          runtime.send({ type: MESSAGE_TYPE, requestId, request: payload }, (error) => {
            if (error === null || error === undefined) return
            const entry = pending.get(requestId)
            if (!entry) return
            pending.delete(requestId)
            if (pending.size === 0) detach()
            entry.settle.reject(new EntraSecretStoreError("transport", "The desktop channel rejected the request."))
          })
        } catch {
          pending.delete(requestId)
          clearTimeout(timer)
          if (pending.size === 0) detach()
          reject(new EntraSecretStoreError("transport", "The desktop channel rejected the request."))
        }
      })
    },
    dispose,
  }
}

/** Translate one Main reply into a value, throwing a classified failure for every unsuccessful answer. */
function unwrap(reply) {
  if (!reply || reply.type !== MESSAGE_TYPE || typeof reply.requestId !== "string") {
    throw new EntraSecretStoreError("transport", "The desktop channel answered with an unexpected message.")
  }
  if (reply.ok === true) return reply.value
  const code = reply.error === "unavailable" || reply.error === "denied" || reply.error === "corrupt" ? reply.error : "invalid"
  if (code === "unavailable") throw new EntraSecretStoreError("unavailable", "Secure storage is unavailable on this device.")
  if (code === "corrupt") throw new EntraSecretStoreError("corrupt", "The stored sign-in could not be verified and was removed.")
  if (code === "denied") throw new EntraSecretStoreError("denied", "Secure storage refused the operation.")
  throw new EntraSecretStoreError("invalid", "Secure storage rejected the request.")
}

/**
 * Validate a stored envelope and its binding.
 *
 * @param {string} raw - JSON text returned by Main.
 * @param {string} binding - The fingerprint this connection requires.
 * @returns {{ refreshToken: string, identity?: object } | undefined} the usable grant facts, or undefined.
 */
function readEnvelope(raw, binding) {
  let value
  try { value = JSON.parse(raw) } catch { return undefined }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  if (Object.keys(value).some(key => !["version", "binding", "refreshToken", "identity"].includes(key))) return undefined
  if (value.version !== 1 || value.binding !== binding) return undefined
  if (typeof value.refreshToken !== "string" || value.refreshToken.length > MAX_REFRESH_TOKEN_LENGTH
    || !REFRESH_TOKEN_PATTERN.test(value.refreshToken)) return undefined
  if (value.identity === undefined) return { refreshToken: value.refreshToken }
  const identity = value.identity
  if (identity === null || typeof identity !== "object" || Array.isArray(identity)) return undefined
  const facts = {}
  for (const key of ["tenantId", "objectId", "username"]) {
    const field = identity[key]
    if (field === undefined) continue
    if (typeof field !== "string" || field.length === 0 || field.length > 320) return undefined
    facts[key] = field
  }
  return { refreshToken: value.refreshToken, identity: facts }
}

/**
 * Whether this device can encrypt at rest, independent of any connection's opt-in.
 *
 * Probes the capability only: it reads and writes no record. Callers use it before offering the setting.
 * The probe releases its channel listeners before returning, so a polling caller cannot accumulate them.
 *
 * @param {object} [options]
 * @param {object} [options.transport] - injectable transport; defaults to a short-lived process channel.
 * @returns {Promise<boolean>} true only when Main reports working platform encryption; never rejects.
 */
export async function isEntraSecretStoreAvailable(options = {}) {
  const injected = options.transport
  const transport = injected ?? createProcessTransport()
  try {
    if (!transport.available) return false
    return unwrap(await transport.request({ op: "availability" })) === "available"
  } catch {
    // A probe that cannot complete is indistinguishable from an unavailable platform for this decision.
    return false
  } finally {
    // Only a transport this call created is torn down; an injected one belongs to its owner.
    if (injected === undefined) transport.dispose()
  }
}

/**
 * The refresh-token store of one connection.
 *
 * @param {object} options
 * @param {object} options.connection - `id`, `tenantId`, `clientId`, `endpoint`, `expectedUsername`.
 * @param {boolean} options.enabled - the user's opt-in; false makes every method a no-op.
 * @param {object} [options.transport] - injectable transport for tests.
 * @returns {object} the store; see the method contracts below.
 */
export function createEntraSecretStore(options) {
  const { connection, enabled, transport: injected } = options
  const owned = injected === undefined
  const transport = injected ?? createProcessTransport()
  const binding = connectionBinding(connection)
  let queue = Promise.resolve()
  let disposed = false
  /** Serialize every operation so one connection's reads, writes, and removals cannot interleave. */
  const enqueue = task => {
    const next = queue.then(task, task)
    queue = next.then(() => undefined, () => undefined)
    return next
  }
  /** Release the channel listeners this store owns; an injected transport belongs to its owner. */
  const release = () => {
    if (!owned || disposed) return
    disposed = true
    transport.dispose?.()
  }
  return {
    enabled: enabled === true,
    binding: enabled === true && transport.available ? binding : undefined,
    /** @returns {Promise<"available" | "unavailable">} capability of the platform encryption. */
    async availability() {
      if (enabled !== true) return "unavailable"
      try {
        return unwrap(await transport.request({ op: "availability" })) === "available" ? "available" : "unavailable"
      } catch {
        return "unavailable"
      }
    },
    /**
     * Read this connection's stored grant.
     * @returns {Promise<{ kind: "ready", refreshToken: string, identity?: object } | { kind: "missing" }
     *   | { kind: "corrupt" } | { kind: "unavailable" }>} the stored grant facts or why none is usable.
     */
    async load() {
      if (enabled !== true || !transport.available) return { kind: "missing" }
      try {
        const raw = await enqueue(() => transport.request({ op: "get", binding }))
        const value = unwrap(raw)
        if (value === undefined || value === null || value === "") return { kind: "missing" }
        const stored = readEnvelope(String(value), binding)
        return stored === undefined ? { kind: "corrupt" } : { kind: "ready", ...stored }
      } catch (error) {
        if (error instanceof EntraSecretStoreError) {
          if (error.code === "corrupt") return { kind: "corrupt" }
          // A switched-off or unreachable platform says nothing about the record's contents.
          if (error.code === "unavailable") return { kind: "unavailable" }
        }
        return { kind: "missing" }
      }
    },
    /**
     * Replace this connection's stored refresh token.
     * @param {{ refreshToken: string, identity?: object }} grant - grant facts; the access token is never stored.
     * @returns {Promise<void>} completion, or a classified rejection.
     */
    async save(grant) {
      if (enabled !== true) return
      const refreshToken = grant?.refreshToken
      if (typeof refreshToken !== "string" || refreshToken.length === 0 || refreshToken.length > MAX_REFRESH_TOKEN_LENGTH
        || !REFRESH_TOKEN_PATTERN.test(refreshToken)) {
        throw new EntraSecretStoreError("invalid", "The grant carries no usable refresh token.")
      }
      const identity = {}
      for (const key of ["tenantId", "objectId", "username"]) {
        const field = grant.identity?.[key]
        if (typeof field === "string" && field.length > 0 && field.length <= 320) identity[key] = field
      }
      const payload = JSON.stringify({ version: 1, binding, refreshToken,
        ...(Object.keys(identity).length === 0 ? {} : { identity }) })
      unwrap(await enqueue(() => transport.request({ op: "put", binding, payload })))
    },
    /** @returns {Promise<void>} completion after every queued operation settled; never rejects. */
    async flush() {
      try { await queue } catch {
        // Queued failures already reached their own callers; flushing only waits for quiescence.
      }
    },
    /**
     * Remove this connection's record. A record that is already gone is success.
     * @returns {Promise<void>} completion, or a classified rejection when the removal did not happen.
     */
    async clear() {
      if (enabled !== true) return
      if (!transport.available) throw new EntraSecretStoreError("transport", "The desktop channel is unavailable.")
      unwrap(await enqueue(() => transport.request({ op: "delete", binding })))
    },
    /** Release the channel listeners; safe to call at any time, and never throws. */
    dispose: release,
  }
}
