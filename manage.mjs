import { createHash } from 'node:crypto';
import { CONNECTION_LIMITS, exportConnections, localConnectionConfig, mergeConnections, normalizeConnections } from './connections.mjs';

const ok = value => ({ ok: true, value });
const failed = (code, message) => ({ ok: false, error: { code, message, details: {} } });
const fields = new Map([
  ['read', []], ['export', []], ['save', ['revision', 'connections']], ['import', ['revision', 'document']],
  ['remember-login', ['id', 'enabled', 'revision']],
  ['sign-in', ['id']], ['sign-out', ['id']], ['cancel', ['id']],
]);
const validRevision = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const rememberLoginStatuses = new Set(['stored', 'not-stored', 'unavailable', 'checking']);

function localConnections(config) {
  return normalizeConnections(config).map(localConnectionConfig);
}

function revisionOf(connections) {
  return createHash('sha256').update(JSON.stringify(connections)).digest('hex');
}

function authorizationUrl(value, tenantId) {
  const url = typeof value === 'string' && value.length < 8192 ? URL.parse(value) : null;
  if (!url || url.origin !== 'https://login.microsoftonline.com' || url.username || url.password || url.hash
      || url.pathname !== `/${tenantId}/oauth2/v2.0/authorize`
      || url.searchParams.get('response_type') !== 'code' || url.searchParams.get('code_challenge_method') !== 'S256') {
    throw new Error('Unexpected authorization address.');
  }
  return url.href;
}

class Conflict extends Error {}
class RememberLoginChangeRequired extends Error {}

function sameCredentialBinding(a, b) {
  return a.id === b.id && a.endpoint === b.endpoint && a.tenantId === b.tenantId && a.clientId === b.clientId
    && (a.expectedUsername ?? '').toLowerCase() === (b.expectedUsername ?? '').toLowerCase();
}

/** Called only through the host's authenticated private Desktop channel. */
export function createGatewayManagement({ getConfig, getAccount, persist, isNativeAuth = () => false,
  rememberLoginAvailable = () => false, clearRememberedLogin }) {
  const pending = new Map();
  const errors = new Set();
  let configWriting = false;
  let disposed = false;

  async function canRememberLogin() {
    try { return (await rememberLoginAvailable()) === true && typeof clearRememberedLogin === 'function'; }
    catch { return false; }
  }

  async function snapshot(config = getConfig(), includeAccounts = true) {
    const connections = localConnections(config);
    const accounts = Object.create(null);
    const canRemember = await canRememberLogin();
    for (const connection of connections) {
      const status = includeAccounts ? getAccount(connection.id)?.snapshot() : undefined;
      const operation = includeAccounts ? pending.get(connection.id) : undefined;
      const configured = connection.enabled && !!connection.clientId;
      accounts[connection.id] = {
        configured,
        signedIn: status?.signedIn === true,
        tenantId: connection.tenantId,
        pending: !!operation && !operation.controller.signal.aborted,
        rememberLoginAvailable: configured && canRemember,
        ...(connection.rememberLogin === true ? {
          rememberLoginStatus: !configured || !canRemember ? 'unavailable'
            : !includeAccounts ? 'checking'
            : rememberLoginStatuses.has(status?.rememberLoginStatus) ? status.rememberLoginStatus : 'not-stored',
        } : {}),
        ...(typeof status?.username === 'string' && status.username.length <= 320 ? { username: status.username } : {}),
        ...(operation?.url ? { authorizationUrl: operation.url } : {}),
        ...(includeAccounts && errors.has(connection.id) ? { error: 'Microsoft Entra sign-in did not complete. Try signing in again.' } : {}),
      };
    }
    return { revision: revisionOf(connections), connections, accounts, nativeAuth: isNativeAuth() };
  }

  function cancel(id) {
    const operation = pending.get(id);
    if (!operation) return;
    operation.url = undefined;
    operation.controller.abort();
  }

  async function writeConfig(payload, signal) {
    const { action, revision } = payload;
    if (!validRevision(revision)
        || (action === 'save' ? !Array.isArray(payload.connections) : typeof payload.document !== 'string')) {
      return failed('invalid-request', 'The configuration editor sent an incomplete edit.');
    }
    let written, validation;
    try {
      if (action === 'save') exportConnections({ connections: payload.connections });
      if (action === 'import' && payload.document.length > CONNECTION_LIMITS.jsonBytes) throw new Error();
    } catch { return failed('invalid-config', 'Check the connection fields and keep the configuration under 256 KiB.'); }
    try {
      await persist({ derive(current) {
        if (disposed || signal?.aborted || revisionOf(localConnections(current)) !== revision) throw new Conflict();
        try {
          const previous = localConnections(current);
          written = action === 'import' ? mergeConnections(current, payload.document)
            : { connections: localConnections({ connections: payload.connections }) };
          const nextById = new Map(written.connections.map(item => [item.id, item]));
          const previousById = new Map(previous.map(item => [item.id, item]));
          if (action === 'save') {
            // Topology drafts, including older clients' payloads, do not own this setting.
            // Existing values can never be lost by omission; new opt-ins require a dedicated action.
            for (const updated of written.connections) {
              const prior = previousById.get(updated.id);
              if (updated.rememberLogin === true && !prior?.rememberLogin) throw new RememberLoginChangeRequired();
              if (prior?.rememberLogin === true) updated.rememberLogin = true;
            }
          }
          for (const prior of previous) {
            const updated = nextById.get(prior.id);
            if (prior.rememberLogin === true && (!updated || (prior.enabled && !updated.enabled)
                || !sameCredentialBinding(prior, updated))) throw new RememberLoginChangeRequired();
            if (isNativeAuth() && (!updated || updated.endpoint !== prior.endpoint || updated.tenantId !== prior.tenantId
                || updated.clientId !== prior.clientId || JSON.stringify(updated.models) !== JSON.stringify(prior.models))) {
              throw new Error('Preserve existing gateway IDs, deployment bindings and legacy models.');
            }
          }
          if (Buffer.byteLength(JSON.stringify(written)) > CONNECTION_LIMITS.jsonBytes) throw new Error('Configuration too large.');
          exportConnections(written);
          return written;
        } catch (error) { validation = error; throw error; }
      } });
    } catch (error) {
      if (error instanceof Conflict) return failed('conflict', 'Settings changed. Reload before applying this edit.');
      if (validation instanceof RememberLoginChangeRequired) return failed('remember-login-change-required',
        'Use the Remember sign-in control before opting in or changing a remembered connection.');
      if (validation) return failed('invalid-config', 'The edit has conflicting IDs, unsupported fields, or exceeds the configuration limits.');
      return failed('save-failed', 'DSH did not save the edit. Reload the settings and try again.');
    }
    if (!written) return failed('save-failed', 'DSH did not apply the edit.');
    // Saving a regular Config field remounts the plugin; this instance must
    // report the committed configuration, not its captured old account map.
    return ok(await snapshot(written, false));
  }

  async function setRememberLogin({ id, enabled, revision }, signal) {
    if (!validRevision(revision) || typeof enabled !== 'boolean') {
      return failed('invalid-request', 'The Remember sign-in request is incomplete.');
    }
    const config = getConfig();
    if (revisionOf(localConnections(config)) !== revision) return failed('conflict', 'Settings changed. Reload before applying this edit.');
    const connection = normalizeConnections(config).find(value => value.id === id);
    if (!connection) return failed('connection-unavailable', 'Save this connection before changing Remember sign-in.');
    if (enabled && (!connection.enabled || !connection.clientId || !await canRememberLogin())) {
      return failed('remember-login-unavailable', 'Windows-protected storage is unavailable. Sign-in lasts only for this DSH session.');
    }
    if (disposed || signal?.aborted) return failed('aborted', 'The operation was cancelled.');
    if (connection.rememberLogin === enabled) return ok(await snapshot(config));
    if (enabled && pending.has(id)) return failed('sign-in-pending', 'Finish or cancel sign-in first.');
    if (!enabled) {
      cancel(id);
      try {
        if (typeof clearRememberedLogin !== 'function') throw new Error();
        await clearRememberedLogin(connection);
      } catch {
        return failed('remember-login-clear-failed', 'Could not clear the saved sign-in. Remember sign-in was not turned off.');
      }
    }
    let written;
    try {
      await persist({ derive(current) {
        const connections = localConnections(current);
        if (disposed || signal?.aborted || revisionOf(connections) !== revision) throw new Conflict();
        written = { connections: connections.map(item => {
          if (item.id !== id) return item;
          const { rememberLogin: _prior, ...data } = item;
          return enabled ? { ...data, rememberLogin: true } : data;
        }) };
        if (Buffer.byteLength(JSON.stringify(written)) > CONNECTION_LIMITS.jsonBytes) throw new Error('Configuration too large.');
        return written;
      } });
    } catch (error) {
      if (error instanceof Conflict) return failed('conflict', 'Settings changed. Reload before applying this edit.');
      return failed('save-failed', 'DSH did not save the edit. Reload the settings and try again.');
    }
    if (!written) return failed('save-failed', 'DSH did not apply the edit.');
    return ok(await snapshot(written, false));
  }

  async function handle(payload, signal) {
    if (disposed || signal?.aborted) return failed('aborted', 'The operation was cancelled.');
    const allowed = payload && typeof payload === 'object' && !Array.isArray(payload)
      && Object.hasOwn(payload, 'action') && fields.get(payload.action);
    if (!allowed || Object.keys(payload).some(key => key !== 'action' && !allowed.includes(key))) {
      return failed('invalid-request', 'Unrecognized gateway settings operation or fields.');
    }
    if (payload.action === 'read') return ok(await snapshot());
    if (payload.action === 'export') {
      try { return ok(exportConnections(getConfig())); }
      catch { return failed('invalid-config', 'This configuration cannot be exported. Check the connection fields and size.'); }
    }
    const { action, id } = payload;
    if (configWriting) return failed('remember-login-busy', 'Wait for the current settings change to finish.');
    if (action !== 'save' && action !== 'import' && (typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id))) {
      return failed('invalid-request', 'Select a connection first.');
    }
    if (action === 'save' || action === 'import' || action === 'remember-login') {
      configWriting = true;
      try {
        return action === 'remember-login' ? await setRememberLogin(payload, signal) : await writeConfig(payload, signal);
      } finally {
        configWriting = false;
      }
    }

    const account = getAccount(id);
    const connection = normalizeConnections(getConfig()).find(value => value.id === id);
    if (!account || !connection || !account.snapshot().configured) return failed('connection-unavailable', 'Save and enable this connection with a public-client ID before signing in.');
    if (action === 'cancel') { cancel(id); return ok(await snapshot()); }
    if (action === 'sign-out') {
      cancel(id);
      errors.delete(id);
      try { await account.signOut(); }
      catch { return failed('sign-out-failed', 'Could not sign out of this connection.'); }
      return ok(await snapshot());
    }
    if (pending.has(id)) return failed('sign-in-pending', 'This connection is already waiting for sign-in.');
    if (account.snapshot().signedIn) return failed('already-signed-in', 'Sign out before switching accounts.');
    errors.delete(id);
    const operation = { controller: new AbortController() };
    pending.set(id, operation);
    void Promise.resolve().then(async () => {
      const signal = operation.controller.signal;
      try {
        signal.throwIfAborted();
        await account.signIn({ signal, notify(value) {
          if (!signal.aborted && pending.get(id) === operation) operation.url = authorizationUrl(value, connection.tenantId);
        } });
      } catch {
        if (!signal.aborted && !disposed && pending.get(id) === operation) errors.add(id);
      } finally {
        if (pending.get(id) === operation) pending.delete(id);
        operation.url = undefined;
      }
    });
    return ok(await snapshot());
  }

  return { handle, dispose() {
    disposed = true;
    for (const id of pending.keys()) cancel(id);
    pending.clear();
    errors.clear();
  } };
}
