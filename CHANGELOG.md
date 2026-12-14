# Changelog

## 0.4.0

- Register an authentication driver for DSH Native Auth Desktop and manage named gateways under the plugin's configuration page. The standard model provider form keeps model IDs, API protocol, capacities and reasoning settings.
- Preserve standalone routes on stock DSH and retain existing legacy IDs on the new edition. Managed bindings never fall back to an API key or an arbitrary provider URL.

## 0.3.0

- Add an Azure AI Gateway section to DSH Desktop's Model Providers settings, with separate named connections and in-memory Entra sign-in per connection.
- Preserve stable provider/model IDs, wire aliases, selected API type, reasoning choices and defaults, and other model capabilities across portable JSON export/import.
- Add explicit, stateless Responses API transport beside Chat Completions. No automatic protocol switching or model calls during setup.
- Keep the existing provider and model IDs when migrating a flat single-connection configuration.

## 0.2.0 — P0 preview

- Publish the DeepSeek Harness adapter as an independent source repository with a disabled, placeholder-only bundle configuration.
- Add explicit per-model Chat Completions capabilities. Reject known unsupported function-tool requests before acquiring credentials, without dropping any tools. Preserve the tool-free title path.
- Report the HTTP stage and allowlisted provider identifiers without copying provider error text or guessing which service rejected the request.
- Add synthetic regression coverage for agent and title request shapes. Local tests and an isolated DSH runtime smoke test are not live Azure validation.

Existing local installations should preserve their private configuration and provider/model IDs. See the setup instructions for the safe way to apply the updated bundle; do not install an unconfigured copy over an existing deployment.
