/** Memory-only grant management; no profile writes and no credential logging. */
export function createSession({ client, tenantId, expectedUsername, now = Date.now }) {
  let grant, refreshFlight;
  let lifetime = new AbortController();
  const usable = (value) => value && typeof value.accessToken === "string"
    && /^[\x21-\x7e]+$/.test(value.accessToken) && Number.isFinite(value.expiresAt);
  const expectedTenant = tenantId.toLowerCase();
  function validate(value) {
    if (!usable(value)) throw new Error("Microsoft Entra did not return a usable grant.");
    const identity = value.identity;
    if (identity?.tenantId?.toLowerCase() !== expectedTenant) throw new Error("Microsoft Entra signed in to a different tenant or did not identify the tenant.");
    if (expectedUsername && identity?.username?.toLowerCase() !== expectedUsername.toLowerCase()) {
      throw new Error("A different Microsoft Entra account signed in. Sign in with the account configured for this provider.");
    }
    return value;
  }
  function signOut() {
    lifetime.abort();
    lifetime = new AbortController();
    grant = undefined;
    refreshFlight = undefined;
  }
  async function signIn({ signal, notify }) {
    if (!client) throw new Error("Configure the Microsoft Entra application client ID before signing in.");
    const scope = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    const next = validate(await client.signIn({ signal: scope, notify }));
    scope.throwIfAborted();
    signOut();
    grant = next;
  }
  function snapshot() {
    return { configured: !!client, signedIn: !!grant, username: grant?.identity?.username };
  }
  return { signIn, signOut, snapshot, async token(signal) {
    signal?.throwIfAborted();
    if (!grant) return undefined;
    if (grant.expiresAt > now() + 90_000) return grant.accessToken;
    if (!refreshFlight) {
      const original = grant;
      const scope = lifetime.signal;
      const flight = Promise.resolve().then(() => client.refresh(original, scope)).then(value => {
        scope.throwIfAborted();
        const next = validate({ ...value, identity: value.identity ?? original.identity });
        if (original.identity?.objectId && next.identity?.objectId !== original.identity.objectId) {
          signOut();
          throw new Error("Microsoft Entra refresh returned a different account; sign in again.");
        }
        if (next.expiresAt <= now()) throw new Error("Microsoft Entra returned an expired access token.");
        grant = next;
        return next.accessToken;
      }).catch(error => {
        if (error?.reauthRequired && grant === original) signOut();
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
