/**
 * Memory-only grant management; no profile writes and no credential logging.
 *
 * A `secretStore` makes the refresh token survive a restart when the user explicitly opted into staying
 * signed in. Without it — and whenever the store is disabled — this module is exactly the memory-only
 * session it was before: no disk access and no IPC. The access token is never persisted on any path.
 *
 * Mounting reads the stored record locally to report whether a sign-in is remembered, and contacts nothing.
 * The network refresh that turns a remembered record into a signed-in session happens only on an explicit
 * model request, so a restart, a settings save, or a build never silently contacts Microsoft Entra.
 *
 * Clearing is fail-closed and single-owner: `signOut` removes the stored record and rejects when the removal
 * did not happen, while `dispose` only drops memory for a remount, retirement, or shutdown.
 */

/**
 * @param {object} options
 * @param {object} [options.client] - Entra client; `signIn` and `refresh`.
 * @param {string} options.tenantId - required tenant of the signed-in account.
 * @param {string} [options.expectedUsername] - required account, when the connection names one.
 * @param {() => number} [options.now] - clock, injectable for tests.
 * @param {object} [options.secretStore] - optional refresh-token store; disabled stores do nothing.
 */
export function createSession({ client, tenantId, expectedUsername, now = Date.now, secretStore }) {
  let grant, refreshFlight;
  let lifetime = new AbortController();
  const usable = (value) => value && typeof value.accessToken === "string"
    && /^[\x21-\x7e]+$/.test(value.accessToken) && Number.isFinite(value.expiresAt);
  const expectedTenant = tenantId.toLowerCase();
  const remembering = secretStore !== undefined && secretStore.enabled === true && secretStore.binding !== undefined;
  /** Local read of the stored record; never contacts the network. */
  let storedGrant;
  let storedRead = !remembering;
  let storedFlight;
  let remembered = false;
  let restoreSupported;
  /** True only while the network refresh of a stored record is in flight. */
  let restoring = false;
  let restoreFlight;
  /**
   * Bumped by every in-memory reset. An asynchronous step only commits while its attempt still owns the
   * current era, so a sign-out or opt-out during an awaited step cannot be undone by that step's completion.
   */
  let era = 0;

  function validate(value) {
    if (!usable(value)) throw new Error("Microsoft Entra did not return a usable grant.");
    const identity = value.identity;
    if (identity?.tenantId?.toLowerCase() !== expectedTenant) throw new Error("Microsoft Entra signed in to a different tenant or did not identify the tenant.");
    if (expectedUsername && identity?.username?.toLowerCase() !== expectedUsername.toLowerCase()) {
      throw new Error("A different Microsoft Entra account signed in. Sign in with the account configured for this provider.");
    }
    return value;
  }
  /** Drop the in-memory grant and stop every in-flight operation that still holds it. */
  function endMemory() {
    lifetime.abort();
    lifetime = new AbortController();
    grant = undefined;
    refreshFlight = undefined;
    // A network restore that is still running can no longer commit; its state must not look pending either.
    restoring = false;
    restoreFlight = undefined;
    storedGrant = undefined;
    storedRead = !remembering;
    storedFlight = undefined;
  }
  /** Grant facts that may be persisted; the access token is deliberately absent. */
  const persistable = (value) => ({ refreshToken: value.refreshToken,
    ...(value.identity === undefined ? {} : { identity: value.identity }) });
  /**
   * Write the current refresh token, unless a reset already superseded this attempt.
   * A failed write never fails the operation that produced the grant; it only reports “not stored”.
   */
  async function persist(value, attempt) {
    if (!remembering || attempt !== era) return;
    const refreshToken = value?.refreshToken;
    if (typeof refreshToken !== "string" || refreshToken === "") return;
    // A device that cannot encrypt must not be attempted at all, so the status is known before the write.
    if (!await capability()) return;
    if (attempt !== era) return;
    try {
      await secretStore.save(persistable(value));
      // A reset during the write owns the record now; this attempt must not claim it back.
      if (attempt === era) {
        remembered = true;
        storedGrant = persistable(value);
        storedRead = true;
      }
    } catch {
      // Storage is best effort: an unavailable or failing record never invalidates a working sign-in.
      if (attempt === era) remembered = false;
    }
  }
  /**
   * Remove the stored record. The era is bumped first, so no queued or in-flight write can restore it.
   * @returns {Promise<void>} completion, or the store's rejection when the record was not removed.
   */
  async function clearRecord() {
    era += 1;
    remembered = false;
    storedGrant = undefined;
    storedRead = true;
    restoring = false;
    restoreFlight = undefined;
    storedFlight = undefined;
    if (!remembering) return;
    // Wait for writers that already started; the bumped era keeps every later one out.
    await secretStore.flush();
    await secretStore.clear();
  }
  /**
   * Best-effort removal while failing closed: the caller already decided the record is unusable, so a
   * storage failure here must not turn a rejected grant into an accepted one.
   */
  async function dropRecord() {
    try { await clearRecord(); } catch {
      // The record is unusable either way; the next read re-verifies it and removes it again.
    }
  }
  /**
   * Sign the user out and delete the remembered sign-in.
   * @returns {Promise<void>} completion; rejects when the stored record could not be removed.
   */
  async function signOut() {
    endMemory();
    await clearRecord();
  }
  /** Memory-only teardown for remount, retirement, or shutdown; the stored record survives. */
  function dispose() {
    endMemory();
    era += 1;
    remembered = false;
    storedRead = true;
    secretStore?.dispose?.();
  }
  /**
   * Compare a refreshed grant with the account facts stored beside the refresh token.
   * @returns true when the stored record describes a different account, which makes it unusable.
   */
  function accountChanged(next, stored) {
    const before = stored ?? {};
    const after = next.identity ?? {};
    const differs = (field) => typeof before[field] === "string" && before[field] !== ""
      && typeof after[field] === "string" && after[field] !== ""
      && before[field].toLowerCase() !== after[field].toLowerCase();
    return differs("objectId") || differs("username") || differs("tenantId");
  }
  /** Resolve the platform capability once; a connection without a store is never capable. */
  async function capability() {
    if (!remembering) return false;
    if (restoreSupported === undefined) {
      restoreSupported = (await secretStore.availability()) === "available";
    }
    return restoreSupported === true;
  }
  /** Read the stored record locally, once per era; contacts nothing. */
  async function readStored() {
    const attempt = era;
    try {
      if (!await capability()) return;
      if (attempt !== era) return;
      const loaded = await secretStore.load();
      if (attempt !== era) return;
      if (loaded.kind === "ready") {
        storedGrant = { refreshToken: loaded.refreshToken,
          ...(loaded.identity === undefined ? {} : { identity: loaded.identity }) };
        remembered = true;
      }
    } catch {
      // An unreadable record leaves the session signed out; the connection still works after a new sign-in.
    } finally {
      if (attempt === era) storedRead = true;
    }
  }
  function ensureStored() {
    storedFlight ??= readStored().finally(() => { storedFlight = undefined; });
    return storedFlight;
  }
  /**
   * Turn the stored record into a session. This is the only network path of persistence, and it runs only
   * when a model request needs a token.
   */
  async function restore() {
    const attempt = era;
    restoring = true;
    try {
      const stored = storedGrant;
      if (!remembering || !client || stored === undefined) return;
      let value;
      try {
        value = await client.refresh({ refreshToken: stored.refreshToken, identity: stored.identity }, lifetime.signal);
      } catch (error) {
        if (attempt !== era) return;
        // A transient failure keeps the record for a later request; only a definitive rejection removes it.
        if (error?.reauthRequired === true) await dropRecord();
        return;
      }
      if (attempt !== era) return;
      let next;
      try {
        next = validate({ ...value, identity: value.identity ?? stored.identity });
      } catch {
        // The stored record names a tenant or account this connection must not use.
        await dropRecord();
        return;
      }
      if (accountChanged(next, stored.identity)) {
        await dropRecord();
        return;
      }
      if (next.expiresAt <= now()) return;
      if (attempt !== era) return;
      grant = next;
      // The refresh rotated the token; the record must follow the newest one.
      await persist(next, attempt);
    } catch {
      // An unexpected failure leaves the session signed out, and the record is verified again next time.
    } finally {
      // `restoring` must never outlive this attempt, even when a reset superseded it.
      restoring = false;
    }
  }
  function ensureRestore() {
    restoreFlight ??= restore().finally(() => { restoreFlight = undefined; });
    return restoreFlight;
  }
  async function signIn({ signal, notify }) {
    if (!client) throw new Error("Configure the Microsoft Entra application client ID before signing in.");
    const scope = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    const next = validate(await client.signIn({ signal: scope, notify }));
    scope.throwIfAborted();
    // A new sign-in replaces both the memory and the record; it never keeps the previous account's record.
    endMemory();
    if (remembering) {
      // Erase an older account before installing the new grant. If the new write
      // fails, a restart must not silently bring back the previous account.
      const clearing = clearRecord();
      const attempt = era;
      await clearing;
      signal?.throwIfAborted();
      if (attempt !== era) return;
    } else {
      era += 1;
    }
    grant = next;
    if (!remembering) return;
    const refreshToken = next.refreshToken;
    if (typeof refreshToken === "string" && refreshToken !== "") await persist(next, era);
  }
  function snapshot() {
    const status = { configured: !!client, signedIn: !!grant, username: grant?.identity?.username };
    // Only a connection that opted into staying signed in reports persistence state, so a session without a
    // store keeps exactly the snapshot it always had. `restoring` stays true until the local record read
    // settles, so a polling surface sees “checking” instead of “not stored” right after mount.
    return remembering
      ? { ...status, remembered, rememberSupported: restoreSupported, restoring: restoring || !storedRead }
      : status;
  }
  // Reading the record locally at mount lets the account surface report “stored” without contacting anyone.
  if (remembering && client) void ensureStored();
  return { signIn, signOut, dispose, snapshot, async token(signal) {
    signal?.throwIfAborted();
    if (!grant && remembering) {
      if (!storedRead) await abortable(ensureStored(), signal);
      if (!grant && storedGrant !== undefined) await abortable(ensureRestore(), signal);
    }
    signal?.throwIfAborted();
    if (!grant) return undefined;
    if (grant.expiresAt > now() + 90_000) return grant.accessToken;
    if (!refreshFlight) {
      const original = grant;
      const scope = lifetime.signal;
      const attempt = era;
      const flight = Promise.resolve().then(() => client.refresh(original, scope)).then(value => {
        scope.throwIfAborted();
        const next = validate({ ...value, identity: value.identity ?? original.identity });
        if (original.identity?.objectId && next.identity?.objectId !== original.identity.objectId) {
          void dropRecord();
          endMemory();
          throw new Error("Microsoft Entra refresh returned a different account; sign in again.");
        }
        if (next.expiresAt <= now()) throw new Error("Microsoft Entra returned an expired access token.");
        if (attempt !== era) throw Object.assign(new Error("This sign-in ended while it was refreshed."), { reauthRequired: true });
        grant = next;
        // Rotation replaces the stored token, so the record follows the newest one.
        void persist(next, attempt);
        return next.accessToken;
      }).catch(error => {
        if (error?.reauthRequired && grant === original) {
          endMemory();
          void dropRecord();
        }
        throw error;
      }).finally(() => { if (refreshFlight === flight) refreshFlight = undefined; });
      refreshFlight = flight;
    }
    return await abortable(refreshFlight, signal);
  } };
}

function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
