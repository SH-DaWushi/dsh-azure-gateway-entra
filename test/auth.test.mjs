import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { request } from "node:http"

import {
  createEntraClient,
  EntraAuthError,
  GATEWAY_SCOPE,
  DEFAULT_SCOPES,
  DEFAULT_REDIRECT_PATH,
} from "../auth.mjs"

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const TENANT = "11111111-2222-3333-4444-555555555555"
const CLIENT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
const TOKEN_URL = "https://login.microsoftonline.com/" + TENANT + "/oauth2/v2.0/token"

function base64url(value) {
  return Buffer.from(value).toString("base64url")
}

/** Unsigned JWT shape only; the client must never verify signatures. */
function makeJwt(claims) {
  return [
    base64url(JSON.stringify({ alg: "RS256", typ: "JWT" })),
    base64url(JSON.stringify(claims)),
    "signature-not-checked",
  ].join(".")
}

function tokenPayload(overrides) {
  const claims = {
    oid: "00000000-0000-0000-0000-00000000aaaa",
    tid: TENANT,
    preferred_username: "user@example.com",
    name: "Test User",
  }
  return {
    access_token: makeJwt(claims),
    expires_in: 3600,
    refresh_token: "refresh-token-1",
    token_type: "Bearer",
    scope: DEFAULT_SCOPES.join(" "),
    ...overrides,
  }
}

function jsonResponse(body, status) {
  const code = status === undefined ? 200 : status
  const text = typeof body === "string" ? body : JSON.stringify(body)
  return {
    ok: code >= 200 && code < 300,
    status: code,
    text: async () => text,
  }
}

/** Records every call so tests can assert on the exact exchange. */
function stubFetch(handler) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init, calls.length)
  }
  impl.calls = calls
  return impl
}

function formOf(init) {
  return new URLSearchParams(String(init.body))
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Only ever dials the local loopback listener. */
function httpRequest(target, options) {
  const opts = options === undefined ? {} : options
  const url = new URL(target)
  return new Promise((resolve, reject) => {
    const req = request({
      host: opts.address === undefined ? "127.0.0.1" : opts.address,
      family: opts.family,
      port: url.port,
      path: url.pathname + url.search,
      method: opts.method === undefined ? "GET" : opts.method,
      headers: { host: opts.hostHeader === undefined ? url.host : opts.hostHeader },
      agent: false,
    }, (response) => {
      let body = ""
      response.setEncoding("utf8")
      response.on("data", (chunk) => { body += chunk })
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }))
    })
    req.on("error", reject)
    req.end()
  })
}

function callbackUrl(redirectUri, params) {
  const url = new URL(redirectUri)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return url.toString()
}

/** Drives sign-in to the point where the authorize URL is known. */
async function beginFlow(client, sessionExtra) {
  const captured = { opened: [] }
  let announce
  const announced = new Promise((resolve) => { announce = resolve })
  const session = {
    notify: (url) => {
      captured.url = url
      announce(url)
    },
    ...(sessionExtra === undefined ? {} : sessionExtra),
  }
  const pending = client.signIn(session)
  pending.catch(() => {})
  const authorizeUrl = await announced
  const redirectUri = new URL(authorizeUrl).searchParams.get("redirect_uri")
  const state = new URL(authorizeUrl).searchParams.get("state")
  return { authorizeUrl, redirectUri, state, pending, captured, session }
}

async function expectClosed(target) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await httpRequest(target)
    } catch {
      return
    }
    await delay(25)
  }
  assert.fail("the loopback listener still accepts connections")
}

/* ------------------------------------------------------------------ */
/* options                                                             */
/* ------------------------------------------------------------------ */

describe("createEntraClient options", () => {
  it("requires an options object", () => {
    assert.throws(() => createEntraClient(), { code: "invalid_options" })
    assert.throws(() => createEntraClient(null), { code: "invalid_options" })
    assert.throws(() => createEntraClient("tenant"), { code: "invalid_options" })
  })

  it("rejects a missing or unusable tenantId", () => {
    const bad = [undefined, "", "  ", "../evil", "tenant/../x", "https://login.microsoftonline.com/x", "a b"]
    for (const tenantId of bad) {
      assert.throws(() => createEntraClient({ tenantId, clientId: CLIENT }), { code: "invalid_options" })
    }
  })

  it("rejects a missing or unusable clientId", () => {
    const bad = [undefined, "", "has space", "a/b", "-leading", "%2e"]
    for (const clientId of bad) {
      assert.throws(() => createEntraClient({ tenantId: TENANT, clientId }), { code: "invalid_options" })
    }
  })

  it("accepts a tenant domain as well as a GUID", () => {
    assert.ok(createEntraClient({ tenantId: "contoso.onmicrosoft.com", clientId: CLIENT }))
    assert.ok(createEntraClient({ tenantId: TENANT, clientId: CLIENT }))
  })

  it("allows only loopback redirect hosts", () => {
    const bad = ["0.0.0.0", "example.com", "::1", "[::1]", "", "LOCALHOST", "127.0.0.1.nip.io", "localhost "]
    for (const redirectHost of bad) {
      assert.throws(() => createEntraClient({ tenantId: TENANT, clientId: CLIENT, redirectHost }), {
        code: "invalid_options",
      })
    }
    assert.ok(createEntraClient({ tenantId: TENANT, clientId: CLIENT, redirectHost: "localhost" }))
    assert.ok(createEntraClient({ tenantId: TENANT, clientId: CLIENT, redirectHost: "127.0.0.1" }))
  })

  it("validates redirectPort", () => {
    for (const redirectPort of [-1, 1.5, 65536, "8080", null]) {
      assert.throws(() => createEntraClient({ tenantId: TENANT, clientId: CLIENT, redirectPort }), {
        code: "invalid_options",
      })
    }
    assert.ok(createEntraClient({ tenantId: TENANT, clientId: CLIENT, redirectPort: 0 }))
    assert.ok(createEntraClient({ tenantId: TENANT, clientId: CLIENT, redirectPort: 53682 }))
  })

  it("validates redirectPath segments and allows the root", () => {
    assert.equal(DEFAULT_REDIRECT_PATH, "/callback")
    const bad = [
      "callback", "//", "/a//b", "/callback?x=1", "/callback#frag", "/../secrets", "/a/./b",
      "/a b", "/callback/", "/%2e%2e/x", "/" + "a".repeat(200), 42, null, "",
    ]
    for (const redirectPath of bad) {
      assert.throws(() => createEntraClient({ tenantId: TENANT, clientId: CLIENT, redirectPath }), {
        code: "invalid_options",
      })
    }
    const good = ["/", "/callback", "/oauth/callback", "/v1/auth.done", "/a_b~c"]
    for (const redirectPath of good) {
      assert.ok(createEntraClient({ tenantId: TENANT, clientId: CLIENT, redirectPath }))
    }
  })

  it("validates scopes", () => {
    for (const scopes of [[], "openid", [""], ["ok", 3], ["has space"]]) {
      assert.throws(() => createEntraClient({ tenantId: TENANT, clientId: CLIENT, scopes }), {
        code: "invalid_options",
      })
    }
    assert.ok(createEntraClient({ tenantId: TENANT, clientId: CLIENT, scopes: [GATEWAY_SCOPE] }))
  })

  it("validates fetchImpl, openBrowser and timeouts", () => {
    assert.throws(() => createEntraClient({ tenantId: TENANT, clientId: CLIENT, fetchImpl: 1 }), {
      code: "invalid_options",
    })
    assert.throws(() => createEntraClient({ tenantId: TENANT, clientId: CLIENT, openBrowser: "x" }), {
      code: "invalid_options",
    })
    for (const timeoutMs of [0, -5, 1.5, 3600001, "1000"]) {
      assert.throws(() => createEntraClient({ tenantId: TENANT, clientId: CLIENT, timeoutMs }), {
        code: "invalid_options",
      })
    }
    for (const networkTimeoutMs of [0, 999, 300001, "30000"]) {
      assert.throws(() => createEntraClient({ tenantId: TENANT, clientId: CLIENT, networkTimeoutMs }), {
        code: "invalid_options",
      })
    }
    assert.ok(createEntraClient({ tenantId: TENANT, clientId: CLIENT, networkTimeoutMs: 30000 }))
  })

  it("refuses reserved authorize parameters in extraAuthorizeParams", () => {
    const reserved = ["client_secret", "redirect_uri", "state", "code_challenge", "scope", "client_id"]
    for (const key of reserved) {
      assert.throws(
        () => createEntraClient({ tenantId: TENANT, clientId: CLIENT, extraAuthorizeParams: { [key]: "x" } }),
        { code: "invalid_options" },
      )
    }
    assert.throws(
      () => createEntraClient({ tenantId: TENANT, clientId: CLIENT, extraAuthorizeParams: { ok: 1 } }),
      { code: "invalid_options" },
    )
  })

  it("exposes a frozen client with signIn and refresh", () => {
    const client = createEntraClient({ tenantId: TENANT, clientId: CLIENT })
    assert.equal(typeof client.signIn, "function")
    assert.equal(typeof client.refresh, "function")
    assert.ok(Object.isFrozen(client))
  })
})

/* ------------------------------------------------------------------ */
/* authorize request                                                   */
/* ------------------------------------------------------------------ */

describe("signIn authorize request", () => {
  it("refuses to hang when no prompt channel exists", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    await assert.rejects(client.signIn(), { code: "no_prompt_channel", operation: "signIn" })
    await assert.rejects(client.signIn({}), { code: "no_prompt_channel" })
  })

  it("builds a PKCE authorize URL bound to a loopback callback", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    const url = new URL(flow.authorizeUrl)
    assert.equal(url.origin, "https://login.microsoftonline.com")
    assert.equal(url.pathname, "/" + TENANT + "/oauth2/v2.0/authorize")
    assert.equal(url.searchParams.get("client_id"), CLIENT)
    assert.equal(url.searchParams.get("response_type"), "code")
    assert.equal(url.searchParams.get("response_mode"), "query")
    assert.equal(url.searchParams.get("code_challenge_method"), "S256")
    assert.equal(url.searchParams.get("code_challenge").length, 43)
    assert.equal(url.searchParams.get("state").length, 43)
    assert.ok(url.searchParams.get("scope").split(" ").includes(GATEWAY_SCOPE))

    const redirectUri = new URL(flow.redirectUri)
    assert.equal(redirectUri.protocol, "http:")
    assert.equal(redirectUri.hostname, "localhost")
    assert.equal(redirectUri.pathname, "/callback")
    assert.ok(Number(redirectUri.port) > 0)

    assert.equal(url.searchParams.has("client_secret"), false)
    assert.equal(url.searchParams.has("client_assertion"), false)
    assert.equal(url.searchParams.has("code"), false)

    await httpRequest(callbackUrl(flow.redirectUri, { code: "the-code", state: flow.state }))
    await flow.pending
  })

  it("uses 127.0.0.1 verbatim when asked", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      redirectHost: "127.0.0.1",
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    assert.equal(new URL(flow.redirectUri).hostname, "127.0.0.1")
    const response = await httpRequest(callbackUrl(flow.redirectUri, { code: "c", state: flow.state }))
    assert.equal(response.status, 200)
    await flow.pending
  })

  it("honours redirectPath in the redirect URI and the callback comparison", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      redirectPath: "/oauth/callback",
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    assert.equal(new URL(flow.redirectUri).pathname, "/oauth/callback")

    const wrongTarget = flow.redirectUri.replace("/oauth/callback", "/callback")
    const wrong = await httpRequest(callbackUrl(wrongTarget, { code: "c", state: flow.state }))
    assert.equal(wrong.status, 404)

    const right = await httpRequest(callbackUrl(flow.redirectUri, { code: "c", state: flow.state }))
    assert.equal(right.status, 200)
    await flow.pending
  })

  it("supports the root redirect path", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      redirectPath: "/",
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    assert.equal(new URL(flow.redirectUri).pathname, "/")
    const target = new URL(flow.redirectUri)
    target.searchParams.set("code", "root-code")
    target.searchParams.set("state", flow.state)
    const response = await httpRequest(target.toString())
    assert.equal(response.status, 200)
    const payload = await flow.pending
    assert.equal(typeof payload.accessToken, "string")
  })

  it("forwards prompt, login_hint and extra authorize parameters", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      prompt: "select_account",
      loginHint: "user@example.com",
      extraAuthorizeParams: { domain_hint: "organizations" },
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    const url = new URL(flow.authorizeUrl)
    assert.equal(url.searchParams.get("prompt"), "select_account")
    assert.equal(url.searchParams.get("login_hint"), "user@example.com")
    assert.equal(url.searchParams.get("domain_hint"), "organizations")
    await httpRequest(callbackUrl(flow.redirectUri, { code: "c", state: flow.state }))
    await flow.pending
  })

  it("never launches a browser when session.notify is present", async () => {
    const opened = []
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      openBrowser: (url) => { opened.push(url) },
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    assert.deepEqual(opened, [])
    await httpRequest(callbackUrl(flow.redirectUri, { code: "c", state: flow.state }))
    await flow.pending
    assert.deepEqual(opened, [])
  })

  it("uses openBrowser only when notify is absent", async () => {
    const opened = []
    let announce
    const announced = new Promise((resolve) => { announce = resolve })
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      openBrowser: (url) => { opened.push(url); announce(url) },
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const pending = client.signIn()
    pending.catch(() => {})
    const url = await announced
    const redirectUri = new URL(url).searchParams.get("redirect_uri")
    const state = new URL(url).searchParams.get("state")
    assert.equal(opened.length, 1)
    await httpRequest(callbackUrl(redirectUri, { code: "c", state }))
    await pending
  })

  it("gives concurrent sign-ins distinct ports and states", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const first = await beginFlow(client)
    const second = await beginFlow(client)
    assert.notEqual(first.redirectUri, second.redirectUri)
    assert.notEqual(first.state, second.state)
    await httpRequest(callbackUrl(first.redirectUri, { code: "c1", state: first.state }))
    await httpRequest(callbackUrl(second.redirectUri, { code: "c2", state: second.state }))
    await Promise.all([first.pending, second.pending])
  })
})

/* ------------------------------------------------------------------ */
/* callback validation                                                 */
/* ------------------------------------------------------------------ */

describe("loopback callback validation", () => {
  it("rejects a mismatched state without consuming the pending flow", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)

    const bad = await httpRequest(callbackUrl(flow.redirectUri, { code: "stolen", state: "not-the-state" }))
    assert.equal(bad.status, 400)
    assert.match(bad.body, /state/i)

    const missing = await httpRequest(callbackUrl(flow.redirectUri, { code: "stolen" }))
    assert.equal(missing.status, 400)

    const good = await httpRequest(callbackUrl(flow.redirectUri, { code: "real-code", state: flow.state }))
    assert.equal(good.status, 200)
    const payload = await flow.pending
    assert.equal(typeof payload.accessToken, "string")
  })

  it("never lets HEAD or other verbs consume the callback", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    const target = callbackUrl(flow.redirectUri, { code: "head-code", state: flow.state })

    const head = await httpRequest(target, { method: "HEAD" })
    assert.equal(head.status, 405)
    assert.equal(head.headers.allow, "GET")

    const post = await httpRequest(target, { method: "POST" })
    assert.equal(post.status, 405)

    // The flow is still waiting, so a proper GET still completes it.
    const good = await httpRequest(target)
    assert.equal(good.status, 200)
    const payload = await flow.pending
    assert.ok(payload.accessToken)
  })

  it("rejects a foreign Host header and an unknown path without consuming the flow", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    const target = callbackUrl(flow.redirectUri, { code: "c", state: flow.state })
    const port = new URL(flow.redirectUri).port

    const rehosted = await httpRequest(target, { hostHeader: "evil.example.com:" + port })
    assert.equal(rehosted.status, 400)

    const noPort = await httpRequest(target, { hostHeader: "localhost" })
    assert.equal(noPort.status, 400)

    const wrongPath = new URL(target)
    wrongPath.pathname = "/elsewhere"
    const notFound = await httpRequest(wrongPath.toString())
    assert.equal(notFound.status, 404)

    const good = await httpRequest(target)
    assert.equal(good.status, 200)
    await flow.pending
  })

  it("accepts the callback over ::1 for localhost when that family is available", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    try {
      const response = await httpRequest(
        callbackUrl(flow.redirectUri, { code: "v6-code", state: flow.state }),
        { address: "::1", family: 6 },
      )
      assert.equal(response.status, 200)
      await flow.pending
    } catch (error) {
      if (error.code === "ECONNREFUSED" || error.code === "ENETUNREACH" || error.code === "EADDRNOTAVAIL") {
        // No IPv6 loopback here: the IPv4 listener alone must still serve the flow.
        const response = await httpRequest(callbackUrl(flow.redirectUri, { code: "v4-fallback", state: flow.state }))
        assert.equal(response.status, 200)
        await flow.pending
        return
      }
      throw error
    }
  })

  it("closes the listener after the callback is consumed", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    const target = callbackUrl(flow.redirectUri, { code: "c", state: flow.state })
    const first = await httpRequest(target)
    assert.equal(first.status, 200)
    await flow.pending
    await expectClosed(target)
  })

  it("sets hardening headers and echoes no query data", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    const response = await httpRequest(callbackUrl(flow.redirectUri, { code: "secret-code-value", state: flow.state }))
    assert.equal(response.headers["x-content-type-options"], "nosniff")
    assert.equal(response.headers["cache-control"], "no-store")
    assert.equal(response.headers["referrer-policy"], "no-referrer")
    assert.match(response.headers["content-security-policy"], /default-src/)
    assert.equal(response.body.includes("secret-code-value"), false)
    assert.equal(response.body.includes(flow.state), false)
    await flow.pending
  })

  it("reports a provider error from the callback and still closes", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    const target = callbackUrl(flow.redirectUri, {
      error: "access_denied",
      error_description: "AADSTS65004: User declined to consent.",
      state: flow.state,
    })
    const response = await httpRequest(target)
    assert.equal(response.status, 200)
    const error = await flow.pending.then(() => null, (err) => err)
    assert.ok(error instanceof EntraAuthError)
    assert.equal(error.code, "sign_in_failed")
    assert.equal(error.operation, "signIn")
    assert.equal(error.providerCode, "access_denied")
    assert.equal(error.providerTraceId, "AADSTS65004")
    assert.equal(error.message.includes("AADSTS65004"), false)
    await expectClosed(target)
  })
})

/* ------------------------------------------------------------------ */
/* token exchange                                                      */
/* ------------------------------------------------------------------ */

describe("code exchange and payload", () => {
  it("posts the code with the matching PKCE verifier and no secret", async () => {
    const fetchImpl = stubFetch(() => jsonResponse(tokenPayload()))
    const client = createEntraClient({ tenantId: TENANT, clientId: CLIENT, fetchImpl })
    const flow = await beginFlow(client)
    const challenge = new URL(flow.authorizeUrl).searchParams.get("code_challenge")

    await httpRequest(callbackUrl(flow.redirectUri, { code: "code-abc", state: flow.state }))
    const payload = await flow.pending

    assert.equal(fetchImpl.calls.length, 1)
    const call = fetchImpl.calls[0]
    assert.equal(call.url, TOKEN_URL)
    assert.equal(call.init.method, "POST")
    assert.equal(call.init.headers["Content-Type"], "application/x-www-form-urlencoded")
    const form = formOf(call.init)
    assert.equal(form.get("grant_type"), "authorization_code")
    assert.equal(form.get("client_id"), CLIENT)
    assert.equal(form.get("code"), "code-abc")
    assert.equal(form.get("redirect_uri"), flow.redirectUri)
    assert.equal(form.has("client_secret"), false)
    assert.equal(form.has("client_assertion"), false)
    const verifier = form.get("code_verifier")
    assert.equal(typeof verifier, "string")
    assert.equal(base64url(createHash("sha256").update(verifier, "utf8").digest()), challenge)
    assert.ok(form.get("scope").split(" ").includes(GATEWAY_SCOPE))

    assert.equal(payload.refreshToken, "refresh-token-1")
    assert.equal(payload.tokenType, "Bearer")
    assert.ok(payload.scopes.includes(GATEWAY_SCOPE))
    assert.ok(Math.abs(payload.expiresAt - (Date.now() + 3600000)) < 5000)
    assert.deepEqual(payload.identity, {
      objectId: "00000000-0000-0000-0000-00000000aaaa",
      tenantId: TENANT,
      username: "user@example.com",
      displayName: "Test User",
    })
  })

  it("falls back through upn, unique_name and email, and omits identity otherwise", async () => {
    const upnClient = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload({
        access_token: makeJwt({ tid: TENANT, upn: "upn@example.com" }),
      }))),
    })
    const flow = await beginFlow(upnClient)
    await httpRequest(callbackUrl(flow.redirectUri, { code: "c", state: flow.state }))
    const payload = await flow.pending
    assert.deepEqual(payload.identity, { tenantId: TENANT, username: "upn@example.com" })

    const opaqueClient = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload({ access_token: "opaque-token" }))),
    })
    const opaqueFlow = await beginFlow(opaqueClient)
    await httpRequest(callbackUrl(opaqueFlow.redirectUri, { code: "c", state: opaqueFlow.state }))
    const opaque = await opaqueFlow.pending
    assert.equal("identity" in opaque, false)
    assert.equal(opaque.accessToken, "opaque-token")
  })

  it("reads identity from the ID token when the access token is opaque", async () => {
    const idToken = makeJwt({
      oid: "00000000-0000-0000-0000-00000000bbbb",
      tid: TENANT,
      preferred_username: "idtoken@example.com",
      name: "ID Token User",
    })
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse({ access_token: "opaque-gateway-token", id_token: idToken, expires_in: 600 })),
    })
    const flow = await beginFlow(client)
    await httpRequest(callbackUrl(flow.redirectUri, { code: "c", state: flow.state }))
    const payload = await flow.pending
    assert.equal(payload.accessToken, "opaque-gateway-token")
    assert.deepEqual(payload.identity, {
      objectId: "00000000-0000-0000-0000-00000000bbbb",
      tenantId: TENANT,
      username: "idtoken@example.com",
      displayName: "ID Token User",
    })
  })

  it("keeps a custom scope list exactly as configured and omits an absent refresh token", async () => {
    const fetchImpl = stubFetch(() => jsonResponse({
      access_token: "token-only",
      expires_in: 120,
      token_type: "Bearer",
    }))
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      scopes: [GATEWAY_SCOPE],
      fetchImpl,
    })
    const flow = await beginFlow(client)
    await httpRequest(callbackUrl(flow.redirectUri, { code: "c", state: flow.state }))
    const payload = await flow.pending
    assert.deepEqual(payload.scopes, [GATEWAY_SCOPE])
    assert.equal(formOf(fetchImpl.calls[0].init).get("scope"), GATEWAY_SCOPE)
    assert.equal(payload.refreshToken, undefined)
    assert.equal(payload.expiresAt > Date.now(), true)
  })

  it("shapes a provider rejection without leaking the code or description", async () => {
    const fetchImpl = stubFetch(() => jsonResponse({
      error: "invalid_grant",
      error_description: "AADSTS70008: The provided authorization code or refresh token has expired.",
    }, 400))
    const client = createEntraClient({ tenantId: TENANT, clientId: CLIENT, fetchImpl })
    const flow = await beginFlow(client)
    await httpRequest(callbackUrl(flow.redirectUri, { code: "super-secret-code", state: flow.state }))
    const error = await flow.pending.then(() => null, (err) => err)
    assert.equal(error.code, "token_endpoint_failed")
    assert.equal(error.operation, "signIn")
    assert.equal(error.providerCode, "invalid_grant")
    assert.equal(error.providerTraceId, "AADSTS70008")
    assert.equal(error.reauthRequired, undefined)
    assert.equal(error.message.includes("super-secret-code"), false)
    assert.equal(error.message.includes("AADSTS70008"), false)
    const shaped = JSON.stringify(error.toJSON())
    assert.equal(shaped.includes("super-secret-code"), false)
    assert.deepEqual(
      Object.keys(error.toJSON()).sort(),
      ["code", "message", "name", "operation", "providerCode", "providerTraceId"],
    )
  })

  it("rejects a successful response without an access token", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse({ token_type: "Bearer", expires_in: 3600 })),
    })
    const flow = await beginFlow(client)
    await httpRequest(callbackUrl(flow.redirectUri, { code: "c", state: flow.state }))
    await assert.rejects(flow.pending, { code: "token_validation_failed" })
  })

  it("rejects a non-JSON success body", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse("<html>gateway</html>")),
    })
    const flow = await beginFlow(client)
    await httpRequest(callbackUrl(flow.redirectUri, { code: "c", state: flow.state }))
    await assert.rejects(flow.pending, { code: "token_validation_failed" })
  })

  it("reports an unreachable token endpoint as a shaped network failure", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND login.microsoftonline.com"), { code: "ENOTFOUND" })
      }),
    })
    const flow = await beginFlow(client)
    await httpRequest(callbackUrl(flow.redirectUri, { code: "c", state: flow.state }))
    const error = await flow.pending.then(() => null, (err) => err)
    assert.equal(error.code, "network_failed")
    assert.equal(error.message.includes("ENOTFOUND"), false)
  })

  it("maps a failing notify callback to notify_failed and releases the port", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    let seen = null
    const pending = client.signIn({ notify: (url) => { seen = url; throw new Error("ui gone") } })
    await assert.rejects(pending, { code: "notify_failed" })
    assert.equal(typeof seen, "string")
    const redirectUri = new URL(seen).searchParams.get("redirect_uri")
    await expectClosed(redirectUri)
  })
})

/* ------------------------------------------------------------------ */
/* cancellation and timeout                                            */
/* ------------------------------------------------------------------ */

describe("cancellation and timeout", () => {
  it("cancels on abort and closes the listener", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const controller = new AbortController()
    const flow = await beginFlow(client, { signal: controller.signal })
    controller.abort()
    await assert.rejects(flow.pending, { code: "auth_cancelled", operation: "signIn" })
    await expectClosed(flow.redirectUri)
  })

  it("rejects an already aborted signal without calling the network", async () => {
    const fetchImpl = stubFetch(() => jsonResponse(tokenPayload()))
    const client = createEntraClient({ tenantId: TENANT, clientId: CLIENT, fetchImpl })
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      client.signIn({ notify: () => {}, signal: controller.signal }),
      { code: "auth_cancelled" },
    )
    assert.equal(fetchImpl.calls.length, 0)
  })

  it("times out even if the notification never settles", async () => {
    const client = createEntraClient({ tenantId: TENANT, clientId: CLIENT, timeoutMs: 30 })
    await assert.rejects(client.signIn({ notify: () => new Promise(() => {}) }), { code: "auth_timeout" })
  })

  it("times out an unanswered sign-in", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      timeoutMs: 200,
      fetchImpl: stubFetch(() => jsonResponse(tokenPayload())),
    })
    const flow = await beginFlow(client)
    const started = Date.now()
    await assert.rejects(flow.pending, { code: "auth_timeout", operation: "signIn" })
    assert.ok(Date.now() - started < 5000)
    await expectClosed(flow.redirectUri)
  })
})

/* ------------------------------------------------------------------ */
/* refresh                                                             */
/* ------------------------------------------------------------------ */

describe("refresh", () => {
  const basePayload = {
    accessToken: "old-access",
    expiresAt: Date.now() - 1000,
    refreshToken: "refresh-token-old",
    tokenType: "Bearer",
    scopes: DEFAULT_SCOPES.slice(),
  }

  it("exchanges the refresh token at the tenant token endpoint without a secret", async () => {
    const fetchImpl = stubFetch(() => jsonResponse(tokenPayload({ refresh_token: "refresh-token-new" })))
    const client = createEntraClient({ tenantId: TENANT, clientId: CLIENT, fetchImpl })
    const payload = await client.refresh(basePayload)

    assert.equal(fetchImpl.calls.length, 1)
    const call = fetchImpl.calls[0]
    assert.equal(call.url, TOKEN_URL)
    assert.equal(call.init.method, "POST")
    const form = formOf(call.init)
    assert.equal(form.get("grant_type"), "refresh_token")
    assert.equal(form.get("refresh_token"), "refresh-token-old")
    assert.equal(form.get("client_id"), CLIENT)
    assert.equal(form.has("client_secret"), false)
    assert.equal(form.has("client_assertion"), false)
    assert.equal(form.has("code"), false)
    assert.ok(form.get("scope").split(" ").includes(GATEWAY_SCOPE))

    assert.equal(payload.refreshToken, "refresh-token-new")
    assert.notEqual(payload.accessToken, "old-access")
    assert.ok(payload.expiresAt > Date.now())
    assert.ok(payload.scopes.includes(GATEWAY_SCOPE))
  })

  it("keeps the previous refresh token when the endpoint does not rotate it", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse({ access_token: "new-access", expires_in: 600 })),
    })
    const payload = await client.refresh(basePayload)
    assert.equal(payload.refreshToken, "refresh-token-old")
    assert.equal(payload.accessToken, "new-access")
  })

  it("refuses a payload without a refresh token before any request", async () => {
    const fetchImpl = stubFetch(() => jsonResponse(tokenPayload()))
    const client = createEntraClient({ tenantId: TENANT, clientId: CLIENT, fetchImpl })
    const error = await client.refresh({ accessToken: "a", expiresAt: 0 }).then(() => null, (err) => err)
    assert.equal(error.code, "no_refresh_token")
    assert.equal(error.reauthRequired, true)
    assert.equal(error.operation, "refresh")
    await assert.rejects(client.refresh(null), { code: "invalid_payload" })
    await assert.rejects(client.refresh("payload"), { code: "invalid_payload" })
    assert.equal(fetchImpl.calls.length, 0)
  })

  it("marks an invalid_grant rejection as needing a new sign-in", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse({
        error: "invalid_grant",
        error_description: "AADSTS50173: The provided grant has expired.",
      }, 400)),
    })
    const error = await client.refresh(basePayload).then(() => null, (err) => err)
    assert.equal(error.code, "refresh_failed")
    assert.equal(error.operation, "refresh")
    assert.equal(error.providerCode, "invalid_grant")
    assert.equal(error.providerTraceId, "AADSTS50173")
    assert.equal(error.reauthRequired, true)
    assert.equal(error.message.includes("AADSTS50173"), false)
    assert.equal(error.message.includes("refresh-token-old"), false)
  })

  it("does not require a new sign-in for an unrelated provider error", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => jsonResponse({ error: "temporarily_unavailable" }, 503)),
    })
    const error = await client.refresh(basePayload).then(() => null, (err) => err)
    assert.equal(error.code, "refresh_failed")
    assert.equal(error.providerCode, "temporarily_unavailable")
    assert.equal(error.reauthRequired, undefined)
  })

  it("cancels a refresh through the caller signal", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch((url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const error = new Error("aborted")
          error.name = "AbortError"
          reject(error)
        }, { once: true })
      })),
    })
    const controller = new AbortController()
    const pending = client.refresh(basePayload, controller.signal)
    setTimeout(() => controller.abort(), 10)
    await assert.rejects(pending, { code: "auth_cancelled", operation: "refresh" })
  })

  it("bounds a hanging refresh with its own timeout", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      networkTimeoutMs: 1000,
      fetchImpl: stubFetch(() => new Promise(() => {})),
    })
    const started = Date.now()
    const error = await client.refresh(basePayload).then(() => null, (err) => err)
    const elapsed = Date.now() - started
    assert.equal(error.code, "network_timeout")
    assert.equal(error.operation, "refresh")
    assert.ok(elapsed >= 900 && elapsed < 15000, "refresh timeout fired after " + elapsed + "ms")
  })

  it("reports a network failure during refresh without leaking the token", async () => {
    const client = createEntraClient({
      tenantId: TENANT,
      clientId: CLIENT,
      fetchImpl: stubFetch(() => { throw new Error("socket hang up") }),
    })
    const error = await client.refresh(basePayload).then(() => null, (err) => err)
    assert.equal(error.code, "network_failed")
    assert.equal(error.message.includes("socket hang up"), false)
  })
})

/* ------------------------------------------------------------------ */
/* hygiene                                                             */
/* ------------------------------------------------------------------ */

describe("module hygiene", () => {
  it("imports no filesystem, logging or process-spawning builtin", async () => {
    const source = await readFile(new URL("../auth.mjs", import.meta.url), "utf8")
    const forbidden = ["console.", "child_process", "node:fs", "require(", "process.env", "spawnSync", "localStorage"]
    for (const needle of forbidden) {
      assert.equal(source.includes(needle), false, "auth.mjs must not reference " + needle)
    }
  })

  it("exposes only the agreed public surface", async () => {
    const module = await import("../auth.mjs")
    assert.deepEqual(Object.keys(module).sort(), [
      "DEFAULT_REDIRECT_PATH",
      "DEFAULT_SCOPES",
      "EntraAuthError",
      "GATEWAY_SCOPE",
      "createEntraClient",
      "default",
    ])
    assert.equal(module.default, module.createEntraClient)
    assert.equal(module.GATEWAY_SCOPE, "https://ai.gateway.azure.com/Data.All")
    assert.ok(module.DEFAULT_SCOPES.includes(module.GATEWAY_SCOPE))
    assert.ok(module.DEFAULT_SCOPES.includes("offline_access"))
  })
})
