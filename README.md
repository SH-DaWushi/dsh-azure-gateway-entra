# Azure AI Gateway · Entra SSO for DeepSeek Harness

A DeepSeek Harness (DSH) model-provider bundle. It signs you in with Microsoft Entra ID and routes Chat Completions requests through an Azure AI Gateway runtime endpoint. No API key is stored.

> **Status: preview, not cloud-verified.** Everything here is checked by offline tests against synthetic requests. The bundle has **not** been validated against a live Azure deployment, and no real model call was made while preparing this release. Treat it as a starting point you verify in your own environment, not as a supported product.

This is an independent, unofficial project. It is not affiliated with, endorsed by, or supported by Microsoft, Azure, OpenAI, or DeepSeek.

中文快速开始见 [docs/quickstart.zh.md](docs/quickstart.zh.md)。

## What it does

- Registers the model provider `azure-gateway-entra` and the model aliases listed under `models`.
- Signs in with OAuth 2.0 authorization code + PKCE (S256) against `https://login.microsoftonline.com/<tenant>/oauth2/v2.0`, using a **public client** app registration and a loopback redirect on `http://localhost` or `http://127.0.0.1` with a temporary port. No client secret, no device code, no Azure CLI.
- Requests the delegated scope `https://ai.gateway.azure.com/Data.All` plus `openid`, `profile`, and `offline_access`.
- Keeps access and refresh tokens in DSH **Host memory only**. They are not written to your profile, settings, or logs, and they disappear when DSH exits or you sign out. The bundle does not call Azure management APIs.
- Sends requests to the configured endpoint with `Authorization: Bearer <Entra token>`. The gateway then authenticates to the model deployment with its own configuration; that is separate and outside this bundle.
- Rejects a sign-in from a different tenant than `tenantId`, and optionally a different account than `expectedUsername`.
- Refuses any endpoint that is not clean HTTPS on a `*.ai.gateway.azure.com` host with a `/<route>/models/openai/v1/chat/completions` path — no port, user info, query, or fragment.

## Requirements

- DSH `0.3.0-rc.1` (the version this bundle was built against; see `engines.dsh`).
- A Microsoft Entra app registration for a **public client** (a native/desktop app registration), with a redirect URI of `http://localhost` (or `http://127.0.0.1`) and delegated permission on the Azure AI Gateway scope, admin-consented in your tenant.
- A gateway runtime endpoint URL and at least one model route alias you are entitled to use. This bundle does not create, deploy, or grant any of these.

## Install and configure

The bundle ships **disabled, with placeholder values only**, so installing it cannot accidentally activate a provider pointed at made-up identifiers. Installing it is a no-op until you supply your own configuration.

1. **Get the directory.** Clone or copy this repository to a local path.
2. **Install it as a local bundle.** In DSH, open **Plugins → Add plugin** and point it at the absolute path of this directory. A local directory installation links the checkout, so later edits to the directory take effect on the next profile recomposition.
3. **Enable and configure it in your own patch layer.** Do not put real identifiers into this repository. Use an id-targeted override in your profile patch layer (`<profile directory>/cordis.patch.yml`), which is applied after every bundle layer. Copy the shape from [`cordis.patch.local.example.yml`](cordis.patch.local.example.yml):

   ```yaml
   - id: azure-gateway-entra
     name: '@local/dsh-azure-gateway-entra'
     disabled: false
     config:
       tenantId: '<your-directory-tenant-id>'
       clientId: '<your-application-client-id>'
       endpoint: 'https://<your-gateway-host>.ai.gateway.azure.com/<route>/models/openai/v1/chat/completions'
       models:
         - id: '<your-model-alias>'
           name: '<your display name>'
   ```

   A row override replaces the whole `config` object, so restate every field you need. Back up your profile patch, merge the override rather than replacing that file, and keep it outside this checkout. Restart DSH Desktop after changing the profile patch. Do not edit this repository's tracked placeholder patch with real identifiers.

4. **Sign in.** Open **Plugins → Installed → Azure AI Gateway (Entra SSO)** and choose **Sign in**. Complete sign-in in your browser with the account that also holds gateway runtime access (for example an AI Gateway model-user role).
5. **Use a model.** In a new DSH session, pick the alias you configured. A real call may incur Azure charges on your subscription.

If sign-in is unavailable, check that the bundle is enabled, `clientId` is set, and DSH is listening on a loopback address. A loopback bind alone is not a user-isolation guarantee.

For an existing installation, back up the private configuration, preserve the provider and model IDs in the override, and check the catalog after restart before sending a request. An existing installation with the same package name must not be enabled alongside this copy.

## Configuration reference

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `tenantId` | UUID string | required | Directory (tenant) ID of the Entra app. Must be a GUID. |
| `clientId` | UUID string | `""` | Application (client) ID of a public-client app. Empty means sign-in is not yet configured. Never a client secret. |
| `expectedUsername` | string | `""` | Optional account guard, such as `name@example.com`. A mismatch fails the grant. |
| `endpoint` | URL string | required | Full gateway Chat Completions URL. Validated as described above. |
| `redirectHost` | `localhost` \| `127.0.0.1` | `localhost` | Loopback host used for the redirect listener. |
| `redirectPort` | integer 0–65535 | `0` | `0` picks a free port. Must match what your app registration tolerates. |
| `redirectPath` | string | `/` | Path the listener answers on. Must match the registered redirect URI. |
| `models` | array | required | At least one entry; `id` values must be unique and non-blank. |

Each `models[]` entry:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `id` | string | required | The route or alias selector sent to the gateway as the model. |
| `name` | string | required | Display name in DSH. |
| `contextWindow` | integer | `0` | `0` leaves DSH's default. |
| `maxOutputTokens` | integer | `0` | `0` leaves DSH's default. |
| `apiStyle` | `chat-completions` | `chat-completions` | The only accepted value. This bundle does not implement the Responses API. |
| `toolSupport` | `supported` \| `unsupported` | unset | Declare verified function-tool support. Omit only when you have not verified it. |
| `reasoningEffort` | `none` \| `low` \| `medium` \| `high` \| `xhigh` | unset | When set, it is sent as `reasoning_effort`, and a caller asking for a different effort is refused locally. |
| `temperatureSupport` | boolean | `false` | Enable only for a route you have verified accepts `temperature`. |
| `stopSupport` | boolean | `false` | Enable only for a route you have verified accepts `stop`. |

## Model capabilities are declared, never guessed

Nothing in this bundle infers a capability from a model name or alias. You declare what you verified, because guessing is exactly how the failure this bundle guards against gets reintroduced.

If a route is declared `toolSupport: unsupported`, a request that carries tools fails locally **before** any token refresh or network call, with a message saying this is a model capability limit. The bundle does not silently drop your tools and does not switch API styles behind your back.

Microsoft documents that GPT-6 family models restrict function tools on Chat Completions; for `gpt-6.2-sol` the documented guidance is that function tools require the Responses API. See [Tool calling with reasoning models](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/reasoning#tool-calling-with-reasoning-models). That is a documented property of the model family. It does **not** by itself tell you which model your gateway alias actually resolves to, and it does not identify why any particular past request was rejected. Confirm the deployment behind your alias before you rely on either conclusion.

If you need tool calling, use an alias verified to support function tools on Chat Completions and declare `toolSupport: supported`. If no such alias exists on your gateway, tool calling through this bundle is not available; adding a Responses API path is not part of this release.

## Limitations

- **Chat Completions only.** Text and tool-call content are supported. Image and file content blocks are rejected locally rather than silently dropped.
- **Single machine, single trusted user.** Sign-in needs a loopback listener. Do not expose this DSH instance through a reverse proxy, tunnel, port forwarding, or shared owner access: while signed in, every session on that Host shares one Entra identity, and anyone who can reach the Host reaches that identity.
- **One gateway endpoint per plugin instance.**
- **Sampling controls are opt-in per model.** `temperature` and `stop` are refused unless you enable them for that model after verifying the route accepts them.
- **Output cap mapping.** DSH's `maxTokens` is sent as `max_completion_tokens`, because current reasoning models reject the deprecated `max_tokens`.
- **No quota, cost, or content-filter management.** Those belong to your gateway and deployment.
- **Not a security boundary against your own machine.** Tokens live in Host memory and are readable by anything already able to run code in that Host.

## Troubleshooting

See [docs/troubleshooting.md](docs/troubleshooting.md). It covers the case where a title request succeeds while the main chat fails, how to read the local failure categories, and what to check before concluding anything about the gateway.

## Verification status

- Offline unit tests cover configuration validation, PKCE and loopback handling, token-refresh rules, request serialization, declared-capability refusal, and stream error mapping, all against synthetic inputs and mocked responses: `node --test test/*.test.mjs`.
- The adapter was mounted in an isolated process using the installed DSH runtime and synthetic configuration, and model registration and local refusal were verified without network requests.
- Not verified: a live Azure sign-in, a live gateway request, real model output, any deployed alias mapping, quota behavior, and rendering inside the DSH Plugins page.
- No Azure resource was created or modified and no live model call was made to produce this preview. Passing local tests does not establish that a deployment works.

## Related files

- [`cordis.patch.yml`](cordis.patch.yml) — the bundle patch: disabled by default, placeholders only.
- [`cordis.patch.local.example.yml`](cordis.patch.local.example.yml) — copy this shape into your **own** profile patch layer for real values.
- [docs/troubleshooting.md](docs/troubleshooting.md), [中文快速开始](docs/quickstart.zh.md).
