import { isIP } from 'node:net';

/** DSH 0.3.0-rc.1 packaged Desktop Host. A Desktop-named profile alone is not proof. */
export function isLocalDesktopHost(ctx, runtime = process) {
  if (runtime.connected !== true || !runtime.versions?.electron) return false;
  const entry = runtime.argv?.[1]?.replaceAll('\\', '/');
  if (!entry?.endsWith('/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js')) return false;
  const host = ctx.get('webServer')?.host;
  const loopback = typeof host === 'string' && (isIP(host) === 4 ? host.startsWith('127.')
    : isIP(host) === 6 && new URL(`http://[${host}]/`).hostname === '[::1]');
  return loopback && ctx.get('connection')?.allowsRemoteAuthorities === false && !ctx.get('liveshareShares');
}

/** Verify the admitted Peer was minted by the installed Desktop private-cookie verifier. */
export function isDesktopPeer(peer, desktopApply) {
  if (typeof desktopApply !== 'function' || peer?.principal?.kind !== 'owner' || peer.signal?.aborted !== false) return false;
  const seen = new Set();
  for (let fiber = peer.ctx?.fiber; fiber && !seen.has(fiber) && seen.size < 16; fiber = fiber.parent?.fiber) {
    if (fiber.runtime?.callback === desktopApply) return true;
    seen.add(fiber);
  }
  return false;
}
