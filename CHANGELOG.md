# Changelog

## 0.5.0

- A sign-in click opens the external browser when its own Microsoft authorization page is ready. A reopen button remains available if the browser does not open.
- Native Auth Desktop can send images to a compatible Chat Completions or Responses deployment when the model declares image input. The matching Desktop update resolves and budgets image attachments before transmission.
- On Windows Native Auth Desktop, each gateway can opt in to remembering the sign-in on this device. Only the refresh grant is encrypted at rest with Windows DPAPI under the current user; access tokens stay in memory.

## 0.4.2

- A model declaring image input no longer fails every text request: the image check now follows the request's own content, and the projected route advertises text only.
- Refusals are raised as typed `LlmError` values, so the Host shows the actual reason instead of the generic "cannot use its configured auth target" diagnostic.

## 0.4.1

- Adding a gateway while the panel runs beside native model authentication no longer drafts a model row its own editor cannot show, which previously made saving fail on fields that were not on screen.
- A refused save now names each outstanding field and its reason instead of only counting them.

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
