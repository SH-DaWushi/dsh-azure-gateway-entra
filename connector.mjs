import { randomUUID } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";

const local = (en, zh) => ({ en, zh });
const signInAction = { kind: "start", operation: "sign-in" };
const signOutAction = { kind: "start", operation: "sign-out" };
const signInLabel = local("Sign in", "登录");
const signOutLabel = local("Sign out", "退出登录");

function hasLocalListener(ctx) {
  const host = ctx.webServer?.host;
  if (typeof host !== "string") return false;
  if (isIPv4(host)) return host.startsWith("127.");
  return isIPv6(host) && new URL(`http://[${host}]/`).hostname === "[::1]";
}

function authorizationUrl(value) {
  if (typeof value !== "string") return undefined;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.hostname !== "login.microsoftonline.com"
      || url.port || url.username || url.password || url.hash) return undefined;
  return url.href;
}

function present({ account, operation, result }) {
  const failure = result?.outcome === "failed"
    ? { text: result.kind === "sign-out"
      ? local("Could not sign out. Try again.", "退出登录失败，请重试。")
      : local("Sign-in was not completed. Check your settings and try again.", "未完成登录，请检查设置后重试。") }
    : undefined;
  const base = { notes: [], ...(failure && { failure }) };
  if (!account.local) return {
    ...base, phase: "unavailable", buttons: [],
    status: local("Available only on a DSH loopback listener", "仅本机 DSH 环回监听可用"),
  };
  if (operation) {
    const buttons = [];
    if (operation.authorizationUrl) buttons.push({
      label: local("Open Microsoft sign-in", "打开微软登录页面"), command: { kind: "open" }, variant: "primary",
    });
    if (operation.cancellable) buttons.push({ label: local("Cancel", "取消"), command: { kind: "cancel" } });
    return { ...base, phase: "connecting", buttons, status: operation.kind === "sign-out"
      ? local("Signing out…", "正在退出登录…")
      : operation.cancellable
        ? local("Waiting for Microsoft sign-in…", "正在等待微软登录…")
        : local("Cancelling sign-in…", "正在取消登录…") };
  }
  if (account.signedIn) return {
    ...base, phase: "connected", status: local("Signed in", "已登录"), badge: local("Signed in", "已登录"),
    buttons: [{ label: signOutLabel, command: signOutAction }],
  };
  if (!account.configured) return {
    ...base, phase: "unavailable", buttons: [],
    status: local("Configure the Azure gateway before signing in", "请先配置 Azure 网关，再登录"),
  };
  return {
    ...base, phase: "disconnected", status: local("Not signed in", "未登录"), connect: signInAction,
    buttons: [{ label: signInLabel, command: signInAction, variant: "primary" }],
  };
}

/** Connect the built-in Plugins page to the plugin’s in-memory sign-in callbacks.
 *  The caller owns endpoint verification, PKCE, deadlines, and checking `signal` before storing tokens.
 *  The account Remote is Host-wide; a loopback bind check is not per-tab authorization.
 */
export function registerConnector(ctx, { packageName, key, signIn, signOut, snapshot }) {
  let active;
  let result;
  let disposed = false;
  const listeners = new Set();
  const changed = () => { for (const listener of listeners) listener(); };
  const readAccount = () => {
    const state = snapshot();
    return { configured: state.configured === true, signedIn: state.signedIn === true, local: hasLocalListener(ctx) };
  };
  const source = {
    snapshot() {
      const account = readAccount();
      if (account.local && active) return { account, operation: {
        id: active.id, kind: active.kind, phase: active.kind === "sign-in" ? "authorizing" : "signing-out",
        cancellable: active.kind === "sign-in" && !active.controller.signal.aborted,
        ...(active.url && { authorizationUrl: active.url }),
      } };
      return { account, ...(result && { result }) };
    },
    observe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh: changed,
    start(kind) {
      if (disposed || !hasLocalListener(ctx)) throw new Error("Azure sign-in requires local DSH access.");
      if (active) throw new Error("An Azure account operation is already running.");
      const { configured, signedIn } = readAccount();
      if (kind === "sign-in" ? !configured || signedIn : kind !== "sign-out" || !signedIn) {
        throw new Error("That Azure account operation is not available.");
      }
      const attempt = { id: randomUUID(), kind, controller: new AbortController() };
      const { signal } = attempt.controller;
      active = attempt;
      result = undefined;
      attempt.done = Promise.resolve().then(async () => {
        let outcome = "failed";
        try {
          signal.throwIfAborted();
          if (kind === "sign-in") {
            await signIn({ signal, notify(value) {
              if (disposed || active !== attempt || signal.aborted || !hasLocalListener(ctx)) return;
              const url = authorizationUrl(value);
              if (!url) throw new Error("Unexpected Microsoft authorization URL.");
              attempt.url = url;
              changed();
            } });
          } else {
            await signOut();
          }
          if (readAccount().signedIn === (kind === "sign-in")) outcome = "succeeded";
        } catch {
          // Underlying failures can carry authentication details; expose fixed copy only.
        }
        if (signal.aborted) outcome = "cancelled";
        if (active !== attempt) return;
        active = undefined;
        if (!disposed) {
          result = { id: attempt.id, kind, outcome };
          changed();
        }
      });
      changed();
      return attempt.id;
    },
    async cancel(id) {
      const attempt = active;
      if (disposed || !hasLocalListener(ctx) || attempt?.kind !== "sign-in" || attempt.id !== id) return;
      if (!attempt.controller.signal.aborted) {
        attempt.url = undefined;
        attempt.controller.abort();
        changed();
      }
      await attempt.done;
    },
  };
  const unregister = ctx.connectorAccounts.register({
    key, packageName, source, present,
    operations: [
      { kind: "sign-in", notice: local("Signed in to Microsoft Entra.", "已登录 Microsoft Entra。") },
      { kind: "sign-out", notice: local("Signed out of this DSH instance.", "已退出此 DSH 实例中的登录。") },
    ],
    copy: {
      title: local("Microsoft Entra account", "Microsoft Entra 账户"),
      hint: local("Sign in in a browser on this computer. The sign-in stays in memory until you sign out or DSH exits.",
        "请在此计算机的浏览器中登录。登录状态仅保存在内存中，退出登录或关闭 DSH 后即清除。"),
      activation: {
        title: local("Sign in to Microsoft Entra", "登录 Microsoft Entra"),
        body: local("Open Microsoft sign-in to use your configured Azure gateway.", "打开微软登录页面，以使用已配置的 Azure 网关。"),
        connect: signInLabel,
      },
    },
  });
  return () => {
    if (disposed) return;
    disposed = true;
    active?.controller.abort();
    listeners.clear();
    unregister();
  };
}
