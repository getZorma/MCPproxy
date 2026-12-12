/**
 * Refreshes `src/fixtures/pve-api-schema.json`, the pinned and trimmed copy of the official
 * Proxmox VE API schema used by the contract test and the fake server.
 *
 *   curl -o /tmp/apidoc.js https://pve.proxmox.com/pve-docs/api-viewer/apidoc.js
 *   node packages/connectors/proxmox/scripts/update-api-schema.ts /tmp/apidoc.js
 *   pnpm exec prettier --write packages/connectors/proxmox/src/fixtures
 *
 * The file is parsed as data (the JSON array assigned to `apiSchema`), never executed.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { API, endpointParams, schemaParamName } from '../src/api.ts';
import type { Endpoint } from '../src/api.ts';

interface SchemaNode {
  path: string;
  info?: Record<string, MethodInfo>;
  children?: SchemaNode[];
}
interface MethodInfo {
  permissions?: unknown;
  allowtoken?: number;
  protected?: number;
  parameters?: { properties?: Record<string, Record<string, unknown>> };
}

const source = process.argv[2];
if (!source) throw new Error('usage: update-api-schema.ts <apidoc.js>');
const text = readFileSync(source, 'utf8');
const start = text.indexOf('[', text.indexOf('apiSchema'));
const end = text.indexOf('\n]', start);
const schema = JSON.parse(text.slice(start, end + 2)) as SchemaNode[];

const byPath = new Map<string, SchemaNode>();
const walk = (nodes: SchemaNode[]) => {
  for (const n of nodes) {
    byPath.set(n.path, n);
    if (n.children) walk(n.children);
  }
};
walk(schema);

const KEEP = ['type', 'optional', 'enum', 'minimum', 'maximum', 'pattern', 'format'];
const endpoints: Record<string, Record<string, unknown>> = {};
for (const ep of Object.values(API) as Endpoint[]) {
  for (const type of ep.types ?? [undefined]) {
    const path = type ? ep.path.replace('{type}', type) : ep.path;
    const node = byPath.get(path);
    const info = node?.info?.[ep.method];
    if (!info) throw new Error(`${ep.method} ${path} is not in the schema`);
    const props = info.parameters?.properties ?? {};
    const wanted = new Set([
      ...endpointParams(ep, type).map(schemaParamName),
      ...(path.match(/\{(\w+)\}/g) ?? []).map((p) => p.slice(1, -1)),
    ]);
    const parameters: Record<string, Record<string, unknown>> = {};
    for (const [name, def] of Object.entries(props)) {
      // Keep every parameter name (so the fake can reject unknown ones) but details only for used ones.
      parameters[name] = wanted.has(name)
        ? Object.fromEntries(
            Object.entries(def).filter(
              ([k, v]) => KEEP.includes(k) && (k !== 'format' || typeof v === 'string'),
            ),
          )
        : { type: def.type, optional: def.optional };
    }
    endpoints[path] ??= {};
    endpoints[path][ep.method] = {
      permissions: info.permissions,
      allowtoken: info.allowtoken,
      ...(info.protected ? { protected: info.protected } : {}),
      parameters,
    };
  }
}

const out = {
  source: 'https://pve.proxmox.com/pve-docs/api-viewer/apidoc.js',
  retrieved: new Date().toISOString().slice(0, 10),
  note: 'Trimmed to the endpoints in src/api.ts. Regenerate with scripts/update-api-schema.ts.',
  endpoints: Object.fromEntries(Object.entries(endpoints).sort(([a], [b]) => a.localeCompare(b))),
};
writeFileSync(
  new URL('../src/fixtures/pve-api-schema.json', import.meta.url),
  `${JSON.stringify(out, null, 2)}\n`,
);
process.stdout.write(`wrote ${Object.keys(endpoints).length} paths\n`);
