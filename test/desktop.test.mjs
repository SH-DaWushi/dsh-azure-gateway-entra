import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDesktopPeer, isLocalDesktopHost } from '../desktop.mjs';

const desktop = { connected: true, argv: ['electron', 'C:/example/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'],
  versions: { electron: '40.0.0' } };
const context = (host = '127.0.0.1', remote = false, share = undefined) => ({
  get: key => ({ webServer: { host }, connection: { allowsRemoteAuthorities: remote }, liveshareShares: share })[key],
});

test('guard requires the Desktop carrier and refuses proxy and sharing settings', () => {
  assert.equal(isLocalDesktopHost(context(), desktop), true);
  assert.equal(isLocalDesktopHost(context('::1'), desktop), true);
  for (const ctx of [context('0.0.0.0'), context('127.0.0.1', true), context('127.0.0.1', false, {}), { get() {} }]) {
    assert.equal(isLocalDesktopHost(ctx, desktop), false);
  }
  assert.equal(isLocalDesktopHost(context(), { ...desktop, argv: ['electron', 'web.js'] }), false);
  assert.equal(isLocalDesktopHost(context(), { ...desktop, connected: false }), false);
});

test('ordinary owner peers cannot manage configuration or obtain authorization URLs', () => {
  const desktopApply = () => {};
  const scope = { runtime: { callback: () => {} } };
  const parent = { runtime: { name: 'host-authentication-desktop', callback: () => {} } };
  parent.parent = { fiber: parent };
  scope.parent = { fiber: parent };
  const lifetime = new AbortController();
  const peer = { principal: { kind: 'owner' }, signal: lifetime.signal, ctx: { fiber: scope } };
  assert.equal(isDesktopPeer(peer, desktopApply), false);
  parent.runtime.callback = desktopApply;
  assert.equal(isDesktopPeer(peer, desktopApply), true);
  assert.equal(isDesktopPeer({ ...peer, principal: { kind: 'share-viewer' } }, desktopApply), false);
  lifetime.abort();
  assert.equal(isDesktopPeer(peer, desktopApply), false);
});
