# Troubleshooting

## A session title works, but the main chat fails with HTTP 400

A title call typically sends text without function definitions. An agent chat can send the full tool catalog. A successful title therefore does not prove that the same alias supports tools. For example, [Microsoft documents](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/reasoning#tool-calling-with-reasoning-models) that `gpt-6.2-sol` supports function tools only on the Responses API. Confirm the actual model behind the gateway alias rather than relying on its name.

- If the alias is known not to support function tools on Chat Completions, set `toolSupport: unsupported`. Requests carrying tools then fail locally before any token refresh or model request. Text-only requests are still eligible to run. The bundle does not drop tools or switch APIs.
- For agent chat, either select an alias verified to support Chat Completions tools or explicitly select Responses for a model whose gateway exposes that operation and supports tools. Only set `toolSupport: supported` after verification. The bundle never switches APIs automatically.
- For a real HTTP 400, `INVALID_REQUEST` is the adapter's normalized category. A `provider.*` identifier, when shown, passed a fixed allowlist. `origin=unknown` means the response alone was insufficient to tell gateway rejection from an upstream failure. If you have read access, look up the request ID and timestamp in [existing gateway telemetry](https://azure.github.io/aigateway/labs/13-monitoring/#find-failed-operations). Do not post the request ID or logs in a public issue.

The regression tests use synthetic inputs and mocked responses. They cover a 39-tool request, a tool-free title request, and local rejection on a route that declares no function-tool support. They do not verify a deployed alias.
