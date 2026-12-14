# Changelog

## 0.2.0 — P0 preview

- Publish the DeepSeek Harness adapter as an independent source repository with a disabled, placeholder-only bundle configuration.
- Add explicit per-model Chat Completions capabilities. Reject known unsupported function-tool requests before acquiring credentials, without dropping any tools. Preserve the tool-free title path.
- Report the HTTP stage and allowlisted provider identifiers without copying provider error text or guessing which service rejected the request.
- Add synthetic regression coverage for agent and title request shapes. Local tests and an isolated DSH runtime smoke test are not live Azure validation.

Existing local installations should preserve their private configuration and provider/model IDs. See the setup instructions for the safe way to apply the updated bundle; do not install an unconfigured copy over an existing deployment.
