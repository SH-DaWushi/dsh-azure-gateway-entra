import { fromDsh } from './runtime-deps.mjs';
import { mountGateway } from './adapter.mjs';
import { normalizeConnections } from './connections.mjs';
import { isDesktopPeer, isLocalDesktopHost } from './desktop.mjs';
import { createGatewayManagement } from './manage.mjs';
import { createModelAuthDriver } from './model-auth-driver.mjs';
import { createEntraSecretStore, isEntraSecretStoreAvailable } from './secret-store.mjs';

export { validateConfig } from './config.mjs';

// Load these one after another: the installed Schemastery CommonJS entry
// cannot be imported concurrently with a package that also imports it.
const z = (await fromDsh('@deepseek-ai/schemastery')).default;
const { LlmAdapter, LlmError, attributionHeaders, resolveRetryPolicy } = await fromDsh('@deepseek-ai/dsh-llm');
const desktopAuthentication = await fromDsh('@deepseek-ai/dsh-host-authentication-desktop').catch(() => undefined);

export const name = 'azure-gateway-entra';
export const inject = ['llm'];

// Preserve absence (optional z.array() inserts [] and can shadow a legacy
// connection). Apply and the editor use the same strict domain validation.
export const Config = z.object({
  connections: z.any().description('Azure AI Gateway connections (edit in Settings → Model Providers).'),
  tenantId: z.string(), clientId: z.string(), expectedUsername: z.string(), endpoint: z.string(),
  redirectHost: z.string(), redirectPort: z.number(), redirectPath: z.string(), models: z.any(),
});

const failure = (code, message) => ({ ok: false, error: { code, message, details: {} } });

export function apply(ctx, config) {
  normalizeConnections(config);
  // This bundle must not create or replace a default model. In non-Desktop
  // compositions this optional fiber stays dormant or provides no credentials.
  ctx.inject(['settings'], local => local.effect(() => local.settings.configure({ auto: false }, ctx.fiber)));
  ctx.inject(['connection', 'webServer'], local => {
    const localHost = () => !!desktopAuthentication && isLocalDesktopHost(local);
    if (!localHost()) return;
    const connections = normalizeConnections(config);
    const getSecretStore = options => createEntraSecretStore(options);
    const runtime = mountGateway({ ctx: local, connections,
      LlmAdapter, LlmError, attributionHeaders,
      retry: resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, name),
      authorize: localHost, authorizeManagement: localHost, createSecretStore: getSecretStore });
    const getSession = id => [...runtime.sessions.values()].find(session => session.connection.id === id);
    let nativeAuth = false;
    local.inject(['modelAuthProviders'], bound => {
      if (bound.modelAuthProviders.version !== 1) return;
      bound.modelAuthProviders.register(createModelAuthDriver({ runtime, connections, localHost, LlmError,
        authorizePeer: peer => isDesktopPeer(peer, desktopAuthentication.apply) }));
      bound.effect(() => {
        nativeAuth = true;
        return () => { nativeAuth = false; };
      });
    });
    const management = createGatewayManagement({
      getConfig: () => config,
      isNativeAuth: () => nativeAuth,
      rememberLoginAvailable: () => localHost() && isEntraSecretStoreAvailable(),
      async clearRememberedLogin(connection) {
        if (!localHost() || connection.rememberLogin !== true) throw new Error('Local Desktop authorization is required.');
        const item = getSession(connection.id);
        if (item) await item.signOut();
        else await getSecretStore({ connection, enabled: true }).clear();
      },
      getAccount: id => {
        const item = getSession(id);
        return item && { signIn: item.signIn, signOut: item.signOut, snapshot: item.account };
      },
      persist: async ({ derive }) => {
        const entry = ctx.fiber.entry;
        const editor = ctx.get('configEditor');
        if (!entry || !editor) throw new Error('The profile configuration editor is unavailable.');
        await editor.edit(entry, derive);
      },
    });
    local.effect(() => () => management.dispose());
    local.connection.rpc.handle('/azure-gateway-entra', async (endpoint, payload, signal, peer) => {
      if (endpoint !== 'configure') return failure('not-found', 'Unknown Azure gateway operation.');
      if (!localHost() || !isDesktopPeer(peer, desktopAuthentication.apply)) {
        return failure('desktop-only', 'Open Model Providers in the private DSH Desktop window.');
      }
      try {
        return await management.handle(payload, signal);
      } catch {
        return failure('management-failed', 'Azure gateway settings could not be changed. Reopen the editor and retry.');
      }
    });
  });
}
