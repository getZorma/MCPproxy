import { hostOf } from './tls';

/** How the dashboard calls the endpoint: unchanged wording for the classic `baseUrl` connectors. */
export function endpointNoun(endpointKeys: readonly string[]): 'base URL' | 'server address' {
  return endpointKeys.length === 1 && endpointKeys[0] === 'baseUrl' ? 'base URL' : 'server address';
}

/**
 * Whether any endpoint key differs. Same rule as the server (`updateInstance`): a missing key
 * equals `undefined`, values are strings, numbers or booleans.
 */
export function endpointChanged(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  endpointKeys: readonly string[],
): boolean {
  return endpointKeys.some((key) => before[key] !== after[key]);
}

/** `[host, port?]` per `<x>Host` endpoint key, paired with `<x>Port`; unset hosts are skipped. */
function hostPorts(
  config: Record<string, unknown>,
  endpointKeys: readonly string[],
): Array<{ host: string; port: string }> {
  const pairs: Array<{ host: string; port: string }> = [];
  for (const key of endpointKeys) {
    const match = /^(.*?)[Hh]ost$/.exec(key);
    if (!match) continue;
    const host = config[key];
    if (typeof host !== 'string' || host.trim() === '') continue;
    const portKey = match[1] ? `${match[1]}Port` : 'port';
    const port = config[portKey];
    pairs.push({
      host: host.trim(),
      port:
        typeof port === 'number' || (typeof port === 'string' && port !== '') ? String(port) : '',
    });
  }
  return pairs;
}

/**
 * Short display of where the server connects: the URL for `baseUrl` connectors, otherwise
 * `host:port` per host/port pair (`imap.example.com:993, smtp.example.com:465`). Empty when unset.
 */
export function upstreamSummary(
  config: Record<string, unknown>,
  endpointKeys: readonly string[],
): string {
  if (endpointKeys.includes('baseUrl')) {
    return typeof config.baseUrl === 'string' ? config.baseUrl : '';
  }
  return hostPorts(config, endpointKeys)
    .map(({ host, port }) => (port ? `${host}:${port}` : host))
    .join(', ');
}

/** The host name for the certificate texts: `hostOf(baseUrl)`, otherwise the first host. */
export function upstreamHost(
  config: Record<string, unknown>,
  endpointKeys: readonly string[],
): string {
  if (endpointKeys.includes('baseUrl')) {
    return hostOf(typeof config.baseUrl === 'string' ? config.baseUrl : '');
  }
  return hostPorts(config, endpointKeys)[0]?.host ?? '';
}
