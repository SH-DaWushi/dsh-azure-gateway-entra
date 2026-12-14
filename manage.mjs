import { createHash } from 'node:crypto';
import { CONNECTION_LIMITS, exportConnections, mergeConnections, normalizeConnections } from './connections.mjs';

const ok = value => ({ ok: true, value });
const failed = (code, message) => ({ ok: false, error: { code, message, details: {} } });
const fields = new Map([
  ['read', []], ['export', []], ['save', ['revision', 'connections']], ['import', ['revision', 'document']],
  ['sign-in', ['id']], ['sign-out', ['id']], ['cancel', ['id']],
]);

function localConnections(config) {
  return normalizeConnections(config).map(({ provider: _provider, ...connection }) => connection);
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

/** Called only through the host's authenticated private Desktop channel. */
export function createGatewayManagement({ getConfig, getAccount, persist, isNativeAuth = () => false }) {
  const pending = new Map();
  const errors = new Set();
  let disposed = false;

  function snapshot(config = getConfig(), includeAccounts = true) {
    const connections = localConnections(config);
    const accounts = Object.create(null);
    for (const connection of connections) {
      const status = includeAccounts ? getAccount(connection.id)?.snapshot() : undefined;
      const operation = includeAccounts ? pending.get(connection.id) : undefined;
      accounts[connection.id] = {
        configured: connection.enabled && !!connection.clientId,
        signedIn: status?.signedIn === true,
        tenantId: connection.tenantId,
        pending: !!operation && !operation.controller.signal.aborted,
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

  async function handle(payload, signal) {
    if (disposed || signal?.aborted) return failed('aborted', 'The operation was cancelled.');
    const allowed = payload && typeof payload === 'object' && !Array.isArray(payload)
      && Object.hasOwn(payload, 'action') && fields.get(payload.action);
    if (!allowed || Object.keys(payload).some(key => key !== 'action' && !allowed.includes(key))) {
      return failed('invalid-request', 'Unrecognized gateway settings operation or fields.');
    }
    if (payload.action === 'read') return ok(snapshot());
    if (payload.action === 'export') {
      try { return ok(exportConnections(getConfig())); }
      catch { return failed('invalid-config', 'This configuration cannot be exported. Check the connection fields and size.'); }
    }
    if (payload.action === 'save' || payload.action === 'import') {
      const { action, revision } = payload;
      if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)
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
            written = action === 'import' ? mergeConnections(current, payload.document)
              : { connections: localConnections({ connections: payload.connections }) };
            if (isNativeAuth()) {
              const next = new Map(written.connections.map(item => [item.id, item]));
              for (const previous of localConnections(current)) {
                const updated = next.get(previous.id);
                if (!updated || updated.endpoint !== previous.endpoint || updated.tenantId !== previous.tenantId
                    || updated.clientId !== previous.clientId
                    || JSON.stringify(updated.models) !== JSON.stringify(previous.models)) {
                  throw new Error('Preserve existing gateway IDs, deployment bindings and legacy models.');
                }
              }
            }
            if (Buffer.byteLength(JSON.stringify(written)) > CONNECTION_LIMITS.jsonBytes) throw new Error('Configuration too large.');
            exportConnections(written);
            return written;
          } catch (error) { validation = error; throw error; }
        } });
      } catch (error) {
        if (error instanceof Conflict) return failed('conflict', 'Settings changed. Reload before applying this edit.');
        if (validation) return failed('invalid-config', 'The edit has conflicting IDs, unsupported fields, or exceeds the configuration limits.');
        return failed('save-failed', 'DSH did not save the edit. Reload the settings and try again.');
      }
      if (!written) return failed('save-failed', 'DSH did not apply the edit.');
      // Saving a regular Config field remounts the plugin; this instance must
      // report the committed configuration, not its captured old account map.
      return ok(snapshot(written, false));
    }

    const id = payload.id;
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id)) return failed('invalid-request', 'Select a connection first.');
    const account = getAccount(id);
    const connection = normalizeConnections(getConfig()).find(value => value.id === id);
    if (!account || !connection || !account.snapshot().configured) return failed('connection-unavailable', 'Save and enable this connection with a public-client ID before signing in.');
    if (payload.action === 'cancel') { cancel(id); return ok(snapshot()); }
    if (payload.action === 'sign-out') {
      cancel(id);
      errors.delete(id);
      try { await account.signOut(); }
      catch { return failed('sign-out-failed', 'Could not sign out of this connection.'); }
      return ok(snapshot());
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
    return ok(snapshot());
  }

  return { handle, dispose() {
    disposed = true;
    for (const id of pending.keys()) cancel(id);
    pending.clear();
    errors.clear();
  } };
}
