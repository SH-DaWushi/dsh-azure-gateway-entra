const protocols = new Map([['openai-completions', 'chat-completions'], ['openai-responses', 'responses']]);

/**
 * Project the native model into the gateway transport without changing its DSH identity.
 *
 * `LlmError` is required, not optional: the Host shows a managed refusal's message
 * only for that typed error and replaces anything else with a generic diagnostic,
 * so every reason below is written into one.
 */
export function createModelAuthDriver({ runtime, connections, localHost, authorizePeer, LlmError }) {
  if (typeof LlmError !== 'function') throw new Error('The model authentication driver requires LlmError.');
  const refuse = message => new LlmError(message, 'INVALID_CONFIG');
  const byId = new Map(connections.map(connection => [connection.id, connection]));
  function resolve(request) {
    if (!localHost()) throw refuse('This authentication method requires local DSH Desktop.');
    const gateway = byId.get(request.ref);
    if (!gateway?.enabled || !gateway.clientId) throw refuse('Select an enabled Azure gateway in the model provider settings.');
    const apiStyle = protocols.get(request.api);
    if (!apiStyle) throw refuse('Select Chat Completions or Responses for this Azure gateway.');
    const { model, options } = request;
    if (!model?.id || !options?.model || model.id !== options.model) throw refuse('The selected native model could not be resolved.');
    const messages = request.imageMessages ?? options.messages;
    if (request.imageMessages === undefined && hasImage(options.messages)) {
      throw new LlmError('The Host did not resolve the Azure gateway request images; update the Host and retry.', 'UNSUPPORTED_CONTENT');
    }
    const input = model.input?.includes('image') ? ['text', 'image'] : ['text'];
    if (!input.includes('image') && hasImage(messages)) {
      throw new LlmError('The selected native model does not declare image input.', 'UNSUPPORTED_CONTENT');
    }
    const prior = gateway.models.find(item => item.id === model.id || item.alias === model.id);
    const compat = model.compat;
    if (compat?.thinkingFormat !== undefined && compat.thinkingFormat !== 'openai') {
      throw refuse('This authentication method supports the standard OpenAI reasoning format only.');
    }
    const level = request.reasoning;
    const map = model.thinkingLevelMap;
    const mapped = level === undefined ? undefined : map?.[level];
    let effort;
    if (level === 'off' && model.reasoning) {
      if (typeof mapped === 'string') effort = mapped;
    } else if (level !== undefined && level !== 'off') {
      if (mapped === null) throw refuse('The selected reasoning level is not supported by this model.');
      effort = typeof mapped === 'string' ? mapped : level;
    }
    const routeModel = { id: model.id, alias: prior?.alias ?? model.id, name: model.name, apiStyle, input,
      // A negative capability from another protocol doesn't constrain this one.
      toolSupport: prior?.apiStyle === apiStyle ? prior.toolSupport : undefined,
      temperatureSupport: prior?.apiStyle === apiStyle && prior.temperatureSupport === true,
      stopSupport: prior?.apiStyle === apiStyle && prior.stopSupport === true,
      reasoningEfforts: effort === undefined ? [] : [effort] };
    const { reasoningEffort: _uiEffort, ...neutral } = options;
    return { routeModel, options: { ...neutral, messages, ...(effort === undefined ? {} : { reasoningEffort: effort }) } };
  }
  return {
    kind: 'azure-entra',
    label: 'Azure AI Gateway · Entra',
    async listTargets(peer, signal) {
      if (signal?.aborted || !localHost() || !authorizePeer(peer)) return [];
      return connections.filter(item => item.enabled && item.clientId).map(({ id, name }) => ({ id, label: name }));
    },
    validate(request) { resolve(request); },
    stream(request) {
      const next = resolve(request);
      return runtime.streamBound(request.ref, next.routeModel, next.options);
    },
  };
}

/** Whether any message carries an image part. */
function hasImage(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some(message => Array.isArray(message?.content)
    && message.content.some(part => part?.type === 'image'));
}
