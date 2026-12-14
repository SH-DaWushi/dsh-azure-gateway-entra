# Azure AI Gateway · Entra SSO for DeepSeek Harness

An independent provider add-on for **DeepSeek Harness Desktop**. On the separate Native Auth edition it adds Azure AI Gateway · Entra as an authentication choice in the existing model provider form; on stock 0.3.0-rc.1 it retains the standalone editor. [中文快速开始](docs/quickstart.zh.md)

## Install and configure

On Native Auth Desktop, add gateways and sign in under **Plugins → Azure AI Gateway · Entra → Configuration**. Then create or edit a custom provider in **Settings → Model Providers**, select **Azure AI Gateway · Entra** and one saved gateway, and set the protocol, models, context and reasoning as usual. The provider stores a gateway reference only. The saved gateway identity (ID, directory, client and endpoint) cannot be replaced or deleted in this version; disable it or add a new gateway. Managed requests use the selected gateway's HTTPS endpoint and require text input; they do not probe models or fall back to an API key.

On stock Desktop:

1. In DSH Desktop `0.3.0-rc.1`, use **Plugins → Add plugin** to install this directory. The bundle starts with no preset connection and makes no Azure requests by itself.
2. Open **Settings → Model Providers → Azure AI Gateway · Entra**. Add a named connection with your Microsoft Entra tenant ID, public-client application ID, and Azure AI Gateway runtime URL. Use your app registration's loopback redirect host, port, and path.
3. Add one or more models. Keep the **model ID** stable for existing sessions. Set the **gateway alias** separately, and select **Chat Completions** or **Responses** per model. Preserve the verified reasoning options and optional default, function-tool support, context window, output token limit, and supported sampling controls. Responses does not accept `stop` in this add-on.
4. Save, then sign in explicitly for the connection. In the main conversation model picker, select the model and, if configured, its reasoning effort. A real model request may incur charges.

The app registration must support OAuth authorization code + PKCE with a loopback redirect and have delegated `https://ai.gateway.azure.com/Data.All` with the required tenant consent. Your signed-in account separately needs runtime access to the gateway. This bundle does not create Azure resources or grant permissions. It only accepts HTTPS on Azure AI Gateway runtime hosts, without URL credentials, ports, queries, or fragments. A connection may specify the gateway's `/…/models/openai/v1` base or either supported operation URL; the model's explicit protocol determines the operation sent.

## Move to another device

Use the editor's **Export** and **Import** functions. The versioned JSON preserves connection and model identifiers, the Entra public-client settings, the gateway URL and the model capabilities, including API type and reasoning. It excludes access tokens, refresh tokens, authorization URLs, and the local account guard. The exported file still contains private deployment details: use a private transfer channel. Import merges only new connection IDs, rejecting the entire import on a conflict. Sign in again separately on the other device.

## Upgrade from the single-connection preview

Back up your private profile configuration and never enable two copies of the bundle together. The new adapter still accepts the old flat configuration and preserves its provider ID, `azure-gateway-entra`, and existing model IDs. The first save in the editor writes it as the named `legacy` connection. Keep the original capabilities when migrating, especially `toolSupport`, as well as the API type, reasoning, and sampling controls. If your legacy settings lived in an edited bundle patch rather than a profile override, copy them into your private profile override before replacing the bundle; see the [fallback template](cordis.patch.local.example.yml). Never commit your filled configuration to the public repository.

## Scope and verification

- This add-on is for a **single trusted user on a local DSH Desktop**. Browser, shared, relayed, and proxied use are not supported. It does not treat a loopback listener alone as proof of identity. Access and refresh tokens stay in Host memory, isolated per connection. Saving configuration can remount the plugin and clear the current grants.
- Model text, tool calls, cancellation, and usage are tested with synthetic streaming responses. Tools are never dropped to make an incompatible route appear usable. For documented model limits and HTTP diagnostics, see [Troubleshooting](docs/troubleshooting.md).
- Real Azure sign-in, gateway routing, and model inference on an actual deployment require separate validation. Fixture tests do not prove a live alias configuration works.
- This is an independent project, not affiliated with or endorsed by Microsoft, Azure, OpenAI, or DeepSeek.

Run the offline suite with `npm test` (Node.js 22 or newer with the built-in test runner and Fetch API).
