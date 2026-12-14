const protocols = new Map([['openai-completions', 'chat-completions'], ['openai-responses', 'responses']]);

/** Project the native model into the gateway transport without changing its DSH identity. */
export function createModelAuthDriver({ runtime, connections, localHost, authorizePeer }) {
  const byId = new Map(connections.map(connection => [connection.id, connection]));
  function resolve(request) {
    if (!localHost()) throw new Error('This authentication method requires local DSH Desktop.');
    const gateway = byId.get(request.ref);
    if (!gateway?.enabled || !gateway.clientId) throw new Error('Select an enabled Azure gateway in the model provider settings.');
    const apiStyle = protocols.get(request.api);
    if (!apiStyle) throw new Error('Select Chat Completions or Responses for this Azure gateway.');
    const { model, options } = request;
    if (!model?.id || !options?.model || model.id !== options.model) throw new Error('The selected native model could not be resolved.');
    if ((model.input ?? []).includes('image')) throw new Error('Azure gateway authentication currently supports text input only.');
    const prior = gateway.models.find(item => item.id === model.id || item.alias === model.id);
    const compat = model.compat;
    if (compat?.thinkingFormat !== undefined && compat.thinkingFormat !== 'openai') {
      throw new Error('This authentication method supports the standard OpenAI reasoning format only.');
    }
    const level = request.reasoning;
    const map = model.thinkingLevelMap;
    const mapped = level === undefined ? undefined : map?.[level];
    let effort;
    if (level === 'off' && model.reasoning) {
      if (typeof mapped === 'string') effort = mapped;
    } else if (level !== undefined && level !== 'off') {
      if (mapped === null) throw new Error('The selected reasoning level is not supported by this model.');
      effort = typeof mapped === 'string' ? mapped : level;
    }
    const routeModel = { id: model.id, alias: prior?.alias ?? model.id, name: model.name, apiStyle,
      // A negative capability from another protocol doesn't constrain this one.
      toolSupport: prior?.apiStyle === apiStyle ? prior.toolSupport : undefined,
      temperatureSupport: prior?.apiStyle === apiStyle && prior.temperatureSupport === true,
      stopSupport: prior?.apiStyle === apiStyle && prior.stopSupport === true,
      reasoningEfforts: effort === undefined ? [] : [effort] };
    const { reasoningEffort: _uiEffort, ...neutral } = options;
    return { routeModel, options: effort === undefined ? neutral : { ...neutral, reasoningEffort: effort } };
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
