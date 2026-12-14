import { fromDsh } from "./runtime-deps.mjs";
import { createEntraClient } from "./auth.mjs";
import { createSession } from "./session.mjs";
import { assertChatCompletionsCapabilities, ChatCompletionsStreamError, streamChatCompletions } from "./stream.mjs";
import { registerConnector } from "./connector.mjs";
import { API_STYLE, REASONING_EFFORTS, resolveModelCapability, TOOL_SUPPORT, validateConfig } from "./config.mjs";

export { validateConfig };

// Load these one after another: schemastery's CommonJS entry is still being
// evaluated when a parallel import reaches it, and the loader then refuses.
const schemastery = await fromDsh("@deepseek-ai/schemastery");
const llm = await fromDsh("@deepseek-ai/dsh-llm");
const z = schemastery.default;
const { LlmAdapter, LlmError, attributionHeaders, resolveRetryPolicy } = llm;
export const name = "azure-gateway-entra";
export const inject = ["llm"];
const packageName = "@local/dsh-azure-gateway-entra";
const effortNames = { none: "None", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high" };
const literals = values => z.union(values.map(value => z.const(value)));
export const Config = z.object({
  tenantId: z.string().required().description("Directory (tenant) ID of the Microsoft Entra app."),
  clientId: z.string().default("").description("Application (client) ID of a public-client Entra app; never a client secret."),
  expectedUsername: z.string().default("").description("Optional account guard, e.g. name@company.com."),
  endpoint: z.string().required().description("Full Azure AI Gateway Chat Completions URL."),
  redirectHost: z.union([z.const("localhost"), z.const("127.0.0.1")]).default("localhost"),
  redirectPort: z.number().min(0).max(65535).step(1).default(0),
  redirectPath: z.string().default("/"),
  models: z.array(z.object({
    id: z.string().required(), name: z.string().required(), contextWindow: z.natural().default(0), maxOutputTokens: z.natural().default(0),
    apiStyle: z.const(API_STYLE).default(API_STYLE).description("This plugin supports Chat Completions only."),
    toolSupport: literals(TOOL_SUPPORT).description("Declare verified Chat Completions tool support. Omit only for unverified routes."),
    reasoningEffort: literals(REASONING_EFFORTS).description("Verified reasoning effort for this route. Omit for the provider default."),
    temperatureSupport: z.boolean().default(false).description("Enable only if this route accepts temperature."),
    stopSupport: z.boolean().default(false).description("Enable only if this route accepts stop sequences."),
  })).required(),
});

export function apply(ctx, config) {
  const endpoint = validateConfig(config);
  const client = config.clientId ? createEntraClient({
    tenantId: config.tenantId, clientId: config.clientId, redirectHost: config.redirectHost,
    redirectPort: config.redirectPort, redirectPath: config.redirectPath,
  }) : undefined;
  const session = createSession({ client, tenantId: config.tenantId, expectedUsername: config.expectedUsername });
  const byId = new Map(config.models.map(model => [model.id, { ...model, capabilities: resolveModelCapability(model) }]));
  const retry = resolveRetryPolicy({ mode: "normal", maxRetries: 0 });
  class GatewayAdapter extends LlmAdapter {
    providerInfo(provider) { return { id: provider, name: "Azure AI Gateway · Entra ID" }; }
    providerRetryPolicy() { return retry; }
    async listModels(provider) { return [...byId.values()].map(m => catalogueEntry(provider, m)); }
    async resolveModel(provider, id) {
      const m = byId.get(id);
      if (!m) throw new LlmError("This Azure AI Gateway model alias is not configured.", "UNKNOWN_MODEL");
      const effort = m.capabilities.reasoningEffort;
      return { ...catalogueEntry(provider, m),
        ...(m.contextWindow > 0 ? { context: { contextWindow: m.contextWindow } } : {}),
        ...(m.maxOutputTokens > 0 ? { defaultMaxTokens: m.maxOutputTokens } : {}),
        ...(effort === undefined ? {} : { reasoning: { efforts: [{ id: effort, name: effortNames[effort] }], defaultEffort: effort } }),
      };
    }
    async *stream(options) {
      const model = byId.get(options.model);
      if (!model) throw new LlmError("This Azure AI Gateway model alias is not configured.", "UNKNOWN_MODEL");
      try {
        if (options.signal?.aborted) throw new LlmError("Azure AI Gateway request cancelled.", "ABORTED");
        assertChatCompletionsCapabilities(options, model.capabilities);
        let accessToken;
        try { accessToken = await session.token(options.signal); }
        catch {
          if (options.signal?.aborted) throw new LlmError("Azure AI Gateway request cancelled.", "ABORTED");
          throw new LlmError("Could not refresh Microsoft Entra sign-in. Check connectivity or sign in again from the plugin page.", "AUTH");
        }
        if (!accessToken) throw new LlmError(client
          ? "Sign in with Microsoft Entra ID on the Azure AI Gateway plugin page."
          : "Set the Entra application client ID on the Azure AI Gateway plugin page, then sign in.", "MISSING_CREDENTIAL");
        yield* streamChatCompletions({ endpoint, accessToken, options, modelCapabilities: model.capabilities,
          attributionHeaders: attributionHeaders() });
      } catch (error) {
        // Keep only the safe failure envelope; upstream details may echo input.
        if (error instanceof ChatCompletionsStreamError) throw LlmError.fromFailure(error.failure);
        throw error;
      }
    }
  }
  const dispose = ctx.llm.registerAdapter([name], new GatewayAdapter());
  ctx.effect(() => () => { session.signOut(); dispose(); });
  ctx.inject(["connectorAccounts", "webServer"], local => local.effect(() => registerConnector(local, {
    packageName, key: name, signIn: session.signIn, signOut: session.signOut, snapshot: session.snapshot,
  })));
}

function catalogueEntry(provider, model) {
  const toolSupport = model.capabilities.toolSupport;
  return { provider, id: model.id, name: model.name, inputModalities: ["text"],
    ...(toolSupport === "unsupported" ? { description: "Tool calls are not supported on this Chat Completions route." } : {}),
  };
}
