/**
 * Configuration validation and the per-model capability vocabulary.
 *
 * Capability rule: nothing here infers a capability from a model name. The
 * documented failure this module exists to prevent is a model that accepts
 * Chat Completions text but rejects function tools outright; guessing from an
 * alias would silently reintroduce it. A model therefore declares what it
 * supports. Legacy entries may leave tool support unknown without claiming it.
 *
 * @module azure-gateway-entra/config
 */

const guid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** The only transport implemented by this plugin. */
export const API_STYLE = 'chat-completions';

/**
 * Reasoning efforts a caller may declare.
 *
 * `minimal` and `max` exist in the wider OpenAI vocabulary but are deliberately
 * absent: the models that reject a wrong effort do so with a hard 400, so the
 * accepted set stays restricted to what Azure documents for the GPT-5/6 family
 * on Chat Completions.
 */
export const REASONING_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh']);

/** Whether a model accepts function tools on its declared API surface. */
export const TOOL_SUPPORT = Object.freeze(['supported', 'unsupported']);

/**
 * Validate one plugin configuration and return its normalized endpoint.
 *
 * @param {object} config - the composed bundle config.
 * @returns {string} the validated endpoint.
 * @throws {Error} a fixed, actionable message naming the field at fault.
 */
export function validateConfig(config) {
  if (config === null || typeof config !== 'object') throw new Error('The Azure AI Gateway configuration must be an object.');
  if (!guid.test(String(config.tenantId))) throw new Error('tenantId must be the Microsoft Entra directory UUID.');
  if (config.clientId && !guid.test(String(config.clientId))) throw new Error('clientId must be the Microsoft Entra application UUID.');

  let u;
  try { u = new URL(config.endpoint); } catch { throw new Error('Supply the full HTTPS Azure AI Gateway Chat Completions endpoint.'); }
  if (u.protocol !== 'https:' || u.port || u.username || u.password || u.search || u.hash
      || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ai\.gateway\.azure\.com$/.test(u.hostname)
      || !/^\/[A-Za-z0-9_-]+\/models\/openai\/v1\/chat\/completions$/.test(u.pathname)) {
    throw new Error('Only a clean HTTPS Azure AI Gateway Chat Completions endpoint is accepted.');
  }

  const declared = Array.isArray(config.models) ? config.models : [];
  const ids = declared.map(model => model && model.id);
  if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !id.trim() || id !== id.trim())) {
    throw new Error('Configure at least one unique, non-blank model alias.');
  }

  for (const model of declared) resolveModelCapability(model);
  return u.href;
}

/**
 * Validate one model entry and normalize its capability record.
 *
 * An undeclared tool capability stays unknown for legacy configurations.
 * Temperature and stop are opt-in; reasoning uses the provider default unless
 * the operator explicitly configures it.
 *
 * @param {object} model - one `models[]` entry.
 * @returns {object} the frozen capability record.
 */
export function resolveModelCapability(model) {
  if (model === null || typeof model !== 'object') throw new Error('Each model entry must be an object.');
  const apiStyle = model.apiStyle === undefined ? API_STYLE : model.apiStyle;
  if (apiStyle !== API_STYLE) {
    throw new Error('models[].apiStyle must be chat-completions. This plugin does not implement the Responses API.');
  }

  if (model.toolSupport !== undefined && !TOOL_SUPPORT.includes(model.toolSupport)) {
    throw new Error('models[].toolSupport must be supported or unsupported when declared.');
  }

  if (model.reasoningEffort !== undefined && !REASONING_EFFORTS.includes(model.reasoningEffort)) {
    throw new Error('models[].reasoningEffort must be one of: ' + REASONING_EFFORTS.join(', ') + '.');
  }

  return Object.freeze({
    apiStyle,
    toolSupport: model.toolSupport,
    reasoningEffort: model.reasoningEffort,
    temperatureSupport: optionalBoolean(model.temperatureSupport, 'temperatureSupport'),
    stopSupport: optionalBoolean(model.stopSupport, 'stopSupport'),
  });
}

/** Read an optional boolean, rejecting anything else. */
function optionalBoolean(value, field) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error('models[].' + field + ' must be a boolean.');
  return value;
}
