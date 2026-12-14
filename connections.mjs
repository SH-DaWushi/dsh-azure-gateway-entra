/** Pure configuration and portable-file operations; no account or network access. */
import { REASONING_EFFORTS as LEGACY_REASONING_EFFORTS, TOOL_SUPPORT } from './config.mjs';

export const CONNECTIONS_VERSION = 1;
export const CONNECTION_LIMITS = Object.freeze({ jsonBytes: 256 * 1024, connections: 32, modelsPerConnection: 128 });
export const LEGACY_PROVIDER = 'azure-gateway-entra';

// These are permitted values, not a capability assertion for any model. In
// particular, declare minimal or max only after verifying the named route.
const CHAT_REASONING_EFFORTS = Object.freeze([...LEGACY_REASONING_EFFORTS, 'minimal']);
export const CONNECTION_REASONING_EFFORTS = Object.freeze([...CHAT_REASONING_EFFORTS, 'max']);

const LEGACY_ID = 'legacy';
const LEGACY_FIELDS = ['tenantId', 'clientId', 'expectedUsername', 'endpoint', 'redirectHost', 'redirectPort', 'redirectPath', 'models'];
const CONFIG_FIELDS = new Set(['connections', ...LEGACY_FIELDS]);
const PORTABLE_CONNECTION_FIELDS = new Set(['id', 'name', 'enabled', ...LEGACY_FIELDS.filter(key => key !== 'expectedUsername')]);
const CONNECTION_FIELDS = new Set([...PORTABLE_CONNECTION_FIELDS, 'expectedUsername', 'rememberLogin']);
const PORTABLE_FIELDS = new Set(['version', 'connections']);
const MODEL_FIELDS = new Set([
  'id', 'name', 'alias', 'apiStyle', 'toolSupport', 'reasoningEffort', 'reasoningEfforts', 'defaultReasoningEffort',
  'temperatureSupport', 'stopSupport', 'contextWindow', 'maxOutputTokens',
]);
const GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const OPERATION = new Map([['chat-completions', '/chat/completions'], ['responses', '/responses']]);
const GATEWAY_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ai\.gateway\.azure\.com$/;
const GATEWAY_URL = /^[Hh][Tt][Tt][Pp][Ss]:\/\/([^/]+)(\/[A-Za-z0-9_-]+\/models\/openai\/v1)(?:\/(?:chat\/completions|responses))?\/?$/;
const utf8 = new TextEncoder();

function fail(path, message) {
  // Values and untrusted field names can include passwords, tokens, or account names.
  throw new Error(`${path} ${message}`);
}

function object(value, fields, path) {
  if (value === null || typeof value !== 'object'
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(path, 'must be an object.');
  const out = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (!fields.has(key)) fail(path, 'contains an unknown or non-portable field.');
    const entry = Object.getOwnPropertyDescriptor(value, key);
    if (!entry.enumerable || !Object.hasOwn(entry, 'value')) fail(path, 'must contain ordinary data properties.');
    out[key] = entry.value;
  }
  return out;
}

function array(value, max, path) {
  if (!Array.isArray(value)) fail(path, 'must be an array.');
  if (value.length > max) fail(path, `must contain at most ${max} entries.`);
  if (Reflect.ownKeys(value).length !== value.length + 1) fail(path, 'must be a dense array without extra fields.');
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(value, String(i));
    if (!entry?.enumerable || !Object.hasOwn(entry, 'value')) fail(path, 'must be a dense array of data values.');
    out.push(entry.value);
  }
  return out;
}

function text(value, path, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && value === '') || value !== value.trim()
      || value.length > CONNECTION_LIMITS.jsonBytes || /[\x00-\x1f\x7f-\x9f]/.test(value)) {
    fail(path, 'must be a plain, trimmed string' + (allowEmpty ? '.' : ' and cannot be empty.'));
  }
  return value;
}

function boolean(value, fallback, path) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') fail(path, 'must be a boolean.');
  return value;
}

function integer(value, fallback, max, path) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > max) fail(path, `must be an integer from 0 to ${max}.`);
  return value === 0 ? 0 : value;
}

function guid(value, path, allowEmpty = false) {
  if (allowEmpty && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || value.length !== 36 || !GUID.test(value)) fail(path, 'must be a Microsoft Entra UUID.');
  return value.toLowerCase();
}

function gatewayBase(value, path) {
  // Match the submitted URL, not URL.pathname (which normalizes dot segments,
  // tabs, and an explicit :443, and drops empty query/fragment delimiters).
  const match = GATEWAY_URL.exec(text(value, path));
  const host = match?.[1].toLowerCase();
  if (!host || host.length > 253 || !GATEWAY_HOST.test(host)) {
    fail(path, 'must be a clean HTTPS Azure AI Gateway v1 URL with no port, user info, query, or fragment.');
  }
  return `https://${host}${match[2]}`;
}

function redirectPath(value, path) {
  if (value === undefined) return '/';
  if (value === '/') return value;
  if (typeof value !== 'string' || value.length > 128 || value !== value.trim() || !value.startsWith('/')
      || value.slice(1).split('/').some(segment => !/^[A-Za-z0-9._~-]+$/.test(segment) || segment === '.' || segment === '..')) {
    fail(path, 'must be "/" or a plain loopback callback path such as "/callback".');
  }
  return value;
}

function choice(value, allowed, path) {
  if (!allowed.includes(value)) fail(path, `must be one of: ${allowed.join(', ')}.`);
  return value;
}

function normalizeModel(value, path) {
  const raw = object(value, MODEL_FIELDS, path);
  const id = text(raw.id, `${path}.id`);
  const name = text(raw.name, `${path}.name`);
  const alias = raw.alias === undefined ? id : text(raw.alias, `${path}.alias`);
  const apiStyle = raw.apiStyle === undefined ? 'chat-completions' : choice(raw.apiStyle, [...OPERATION.keys()], `${path}.apiStyle`);
  const toolSupport = raw.toolSupport === undefined ? undefined : choice(raw.toolSupport, TOOL_SUPPORT, `${path}.toolSupport`);
  const allowedEfforts = apiStyle === 'responses' ? CONNECTION_REASONING_EFFORTS : CHAT_REASONING_EFFORTS;
  const reasoningEffort = raw.reasoningEffort === undefined ? undefined
    : choice(raw.reasoningEffort, allowedEfforts, `${path}.reasoningEffort`);
  const reasoningEfforts = raw.reasoningEfforts === undefined ? (reasoningEffort === undefined ? [] : [reasoningEffort])
    : array(raw.reasoningEfforts, allowedEfforts.length, `${path}.reasoningEfforts`)
      .map(effort => choice(effort, allowedEfforts, `${path}.reasoningEfforts`));
  if (new Set(reasoningEfforts).size !== reasoningEfforts.length) fail(`${path}.reasoningEfforts`, 'must not contain duplicates.');
  if (reasoningEffort !== undefined && !reasoningEfforts.includes(reasoningEffort)) {
    fail(`${path}.reasoningEffort`, 'must be included in reasoningEfforts.');
  }
  const defaultReasoningEffort = raw.defaultReasoningEffort === undefined ? reasoningEffort
    : choice(raw.defaultReasoningEffort, allowedEfforts, `${path}.defaultReasoningEffort`);
  if (defaultReasoningEffort !== undefined && !reasoningEfforts.includes(defaultReasoningEffort)) {
    fail(`${path}.defaultReasoningEffort`, 'must be included in reasoningEfforts.');
  }
  if (reasoningEffort !== undefined && defaultReasoningEffort !== reasoningEffort) {
    fail(`${path}.defaultReasoningEffort`, 'must agree with the legacy reasoningEffort when both are specified.');
  }
  const stopSupport = boolean(raw.stopSupport, false, `${path}.stopSupport`);
  if (apiStyle === 'responses' && stopSupport) fail(`${path}.stopSupport`, 'cannot be enabled for the Responses API.');

  return {
    id, name, alias, apiStyle,
    ...(toolSupport === undefined ? {} : { toolSupport }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    reasoningEfforts,
    ...(defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort }),
    temperatureSupport: boolean(raw.temperatureSupport, false, `${path}.temperatureSupport`),
    stopSupport,
    contextWindow: integer(raw.contextWindow, 0, Number.MAX_SAFE_INTEGER, `${path}.contextWindow`),
    maxOutputTokens: integer(raw.maxOutputTokens, 0, Number.MAX_SAFE_INTEGER, `${path}.maxOutputTokens`),
  };
}

function uniqueIds(entries, path) {
  const seen = new Map();
  for (const [i, { id }] of entries.entries()) {
    if (seen.has(id)) fail(`${path}[${i}].id`, `conflicts with ${path}[${seen.get(id)}].id; IDs must be unique.`);
    seen.set(id, i);
  }
  return entries;
}

function connection(value, path, fields = CONNECTION_FIELDS) {
  const raw = object(value, fields, path);
  const id = text(raw.id, `${path}.id`);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(id)) {
    fail(`${path}.id`, 'must be a lowercase slug of 1–64 letters, digits, or hyphens, starting and ending with a letter or digit.');
  }
  const redirectHost = raw.redirectHost === undefined ? 'localhost'
    : choice(raw.redirectHost, ['localhost', '127.0.0.1'], `${path}.redirectHost`);
  return {
    id,
    name: text(raw.name, `${path}.name`),
    provider: id === LEGACY_ID ? LEGACY_PROVIDER : `${LEGACY_PROVIDER}-${id}`,
    enabled: boolean(raw.enabled, true, `${path}.enabled`),
    rememberLogin: boolean(raw.rememberLogin, false, `${path}.rememberLogin`),
    tenantId: guid(raw.tenantId, `${path}.tenantId`),
    clientId: guid(raw.clientId, `${path}.clientId`, id === LEGACY_ID),
    ...(raw.expectedUsername === undefined ? {} : { expectedUsername: text(raw.expectedUsername, `${path}.expectedUsername`, true) }),
    endpoint: gatewayBase(raw.endpoint, `${path}.endpoint`),
    redirectHost,
    redirectPort: integer(raw.redirectPort, 0, 65535, `${path}.redirectPort`),
    redirectPath: redirectPath(raw.redirectPath, `${path}.redirectPath`),
    models: uniqueIds(array(raw.models, CONNECTION_LIMITS.modelsPerConnection, `${path}.models`)
      .map((item, i) => normalizeModel(item, `${path}.models[${i}]`)), `${path}.models`),
  };
}

/** Normalize one named connection. `legacy` is reserved for the existing provider ID. */
export function normalizeConnection(raw) {
  return connection(raw, 'connection');
}

/** Explicit connections take precedence over known legacy fields, including an empty list. */
export function normalizeConnections(config) {
  const raw = object(config, CONFIG_FIELDS, 'config');
  if (raw.connections !== undefined) {
    return uniqueIds(array(raw.connections, CONNECTION_LIMITS.connections, 'connections')
      .map((item, i) => connection(item, `connections[${i}]`)), 'connections');
  }
  if (LEGACY_FIELDS.every(key => raw[key] === undefined)) return [];
  const { connections: _connections, ...legacy } = raw;
  return [connection({ ...legacy, id: LEGACY_ID, name: 'Azure AI Gateway · Entra ID' }, 'legacy connection')];
}

/** Route every model from the fixed base to its declared, allowlisted operation. */
export function modelEndpoint(connection, model) {
  const operation = OPERATION.get(model?.apiStyle ?? 'chat-completions');
  if (!operation) fail('model.apiStyle', 'must be chat-completions or responses.');
  return gatewayBase(connection?.endpoint, 'connection.endpoint') + operation;
}

function portableConfig({ provider: _provider, expectedUsername: _account, rememberLogin: _localOptIn, ...config }) {
  return config;
}

/** Local schema: absence means off, as on older versions. */
export function localConnectionConfig({ provider: _provider, rememberLogin, ...config }) {
  return rememberLogin === true ? { ...config, rememberLogin: true } : config;
}

function jsonSizeError() {
  fail('Connection JSON', `must not exceed ${CONNECTION_LIMITS.jsonBytes} UTF-8 bytes.`);
}

/** Cap allocation/output incrementally, without serializing an arbitrarily large list first. */
function serializePortable(connections) {
  const chunks = [];
  let bytes = 0;
  const add = chunk => {
    if (chunk.length > CONNECTION_LIMITS.jsonBytes - bytes) jsonSizeError();
    bytes += utf8.encode(chunk).length;
    if (bytes > CONNECTION_LIMITS.jsonBytes) jsonSizeError();
    chunks.push(chunk);
  };
  add(`{"version":${CONNECTIONS_VERSION},"connections":[`);
  for (const [i, { models, ...metadata }] of connections.entries()) {
    if (i) add(',');
    add(JSON.stringify(metadata).slice(0, -1));
    add(',"models":[');
    for (const [j, model] of models.entries()) {
      if (j) add(',');
      add(JSON.stringify(model));
    }
    add(']}');
  }
  add(']}');
  return chunks.join('');
}

/** Export topology and capabilities only. Tenant/client IDs and URLs remain private configuration. */
export function exportConnections(config) {
  return serializePortable(normalizeConnections(config).map(portableConfig));
}

/** JSON.parse silently overwrites conflicting duplicate keys. Refuse duplicates at every level. */
function rejectDuplicateJsonKeys(json) {
  const objects = [];
  for (let i = 0; i < json.length; i++) {
    switch (json[i]) {
      case '{': objects.push(new Set()); break;
      case '}': objects.pop(); break;
      case '"': {
        const start = i++;
        while (json[i] !== '"') {
          if (json[i] === '\\') i++;
          i++;
        }
        let next = i + 1;
        while (/[\t\r\n ]/.test(json[next] ?? '')) next++;
        if (json[next] === ':') {
          const key = JSON.parse(json.slice(start, i + 1));
          const keys = objects[objects.length - 1];
          if (keys.has(key)) fail('Connection JSON', 'must not contain duplicate object fields.');
          keys.add(key);
        }
        break;
      }
    }
  }
}

/** Validate the entire portable payload before returning new, writable config data. */
export function importConnections(json) {
  const isText = typeof json === 'string';
  let parsed = json;
  if (isText) {
    if (json.length > CONNECTION_LIMITS.jsonBytes || utf8.encode(json).length > CONNECTION_LIMITS.jsonBytes) jsonSizeError();
    try { parsed = JSON.parse(json); }
    catch { fail('Connection JSON', 'is not valid JSON.'); }
    rejectDuplicateJsonKeys(json);
  }
  const raw = object(parsed, PORTABLE_FIELDS, 'portable config');
  if (raw.version !== CONNECTIONS_VERSION) fail('portable config.version', `must be ${CONNECTIONS_VERSION}.`);
  const connections = uniqueIds(array(raw.connections, CONNECTION_LIMITS.connections, 'connections')
    .map((item, i) => connection(item, `connections[${i}]`, PORTABLE_CONNECTION_FIELDS)), 'connections').map(portableConfig);
  // Check the canonical size too: defaults expand a compact input, and an
  // accepted portable file must be exportable again on the destination device.
  serializePortable(connections);
  return { connections };
}

/** Merge in order without overwriting any existing connection or mutating either input. */
export function mergeConnections(config, json) {
  const existing = normalizeConnections(config).map(localConnectionConfig);
  const incoming = importConnections(json).connections;
  const connections = uniqueIds([...existing, ...incoming], 'merged connections');
  if (connections.length > CONNECTION_LIMITS.connections) {
    fail('merged connections', `must contain at most ${CONNECTION_LIMITS.connections} entries.`);
  }
  return { connections };
}
