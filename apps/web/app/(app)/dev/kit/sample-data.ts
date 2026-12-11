import { sliceKeysetPage, decodeCursor, type KeysetPage } from '@/lib/ui/cursor';
import type { GrantPreview, GrantPreviewInput, GrantSubject, GrantTool } from '@/lib/ui/grants';
import { countByRisk, toolsInScope } from '@/lib/ui/grants';
import type { FieldSpec } from '@/lib/ui/schema-form';
import type { ProbeCertificate, ProbeStep } from '@/components/probe-checklist';

/** Sample data for the component showcase. Nothing here talks to a backend. */

export interface AuditRow {
  id: string;
  time: string;
  user: string;
  tool: string;
  outcome: 'ok' | 'denied' | 'error';
}

const USERS = ['alice', 'bob', 'carol', 'svc-backup'];
const TOOLS = ['pve_node_list', 'pve_guest_status', 'pve_guest_start', 'pve_guest_delete'];
const OUTCOMES: AuditRow['outcome'][] = ['ok', 'ok', 'ok', 'denied', 'error'];

const ALL_ROWS: AuditRow[] = Array.from({ length: 57 }, (_, i) => {
  const id = 57 - i;
  const minutes = i * 7;
  const at = new Date(Date.UTC(2026, 11, 11, 20, 0) - minutes * 60_000);
  return {
    id: String(id),
    time: at.toISOString().slice(0, 16).replace('T', ' '),
    user: USERS[id % USERS.length]!,
    tool: TOOLS[id % TOOLS.length]!,
    outcome: OUTCOMES[id % OUTCOMES.length]!,
  };
});

/** Mimics a keyset query: filter, order newest first, fetch `limit + 1`. */
export function queryAudit(options: {
  q?: string;
  outcome?: string;
  cursor?: string;
  limit: number;
}): KeysetPage<AuditRow> {
  const cursor = decodeCursor(options.cursor);
  const q = options.q?.toLowerCase();
  const matching = ALL_ROWS.filter(
    (row) =>
      (!q || row.user.includes(q) || row.tool.includes(q)) &&
      (!options.outcome || row.outcome === options.outcome),
  );
  let fetched: AuditRow[];
  if (cursor?.dir === 'older') {
    fetched = matching.filter((r) => Number(r.id) < Number(cursor.key)).slice(0, options.limit + 1);
  } else if (cursor?.dir === 'newer') {
    fetched = matching
      .filter((r) => Number(r.id) > Number(cursor.key))
      .reverse()
      .slice(0, options.limit + 1);
  } else {
    fetched = matching.slice(0, options.limit + 1);
  }
  return sliceKeysetPage(fetched, { limit: options.limit, cursor, keyOf: (r) => r.id });
}

export const SAMPLE_TOOLS: GrantTool[] = [
  { name: 'pve_node_list', title: 'List nodes', risk: 'read' },
  { name: 'pve_node_status', title: 'Node status', risk: 'read' },
  { name: 'pve_guest_list', title: 'List guests', risk: 'read' },
  { name: 'pve_guest_status', title: 'Guest status', risk: 'read' },
  { name: 'pve_task_status', title: 'Task status', risk: 'read' },
  { name: 'pve_guest_start', title: 'Start guest', risk: 'write' },
  { name: 'pve_guest_shutdown', title: 'Shut down guest', risk: 'write' },
  { name: 'pve_snapshot_create', title: 'Create snapshot', risk: 'write' },
  { name: 'pve_guest_stop', title: 'Stop guest (power off)', risk: 'destructive' },
  { name: 'pve_guest_delete', title: 'Delete guest', risk: 'destructive' },
  {
    name: 'pve_snapshot_rollback',
    title: 'Roll back snapshot',
    risk: 'destructive',
    disabled: true,
  },
];

export const SAMPLE_SUBJECTS: GrantSubject[] = [
  { kind: 'user', id: 'u-alice', label: 'alice', detail: 'Admin' },
  { kind: 'user', id: 'u-bob', label: 'bob', detail: 'User' },
  { kind: 'user', id: 'u-svc', label: 'svc-backup', detail: 'Service account' },
  { kind: 'group', id: 'g-ops', label: 'operators', detail: '5 members' },
  { kind: 'group', id: 'g-readonly', label: 'read-only', detail: '12 members' },
];

export async function samplePreview(input: GrantPreviewInput): Promise<GrantPreview> {
  await new Promise((resolve) => setTimeout(resolve, 250));
  const covered = toolsInScope(SAMPLE_TOOLS, input.scope);
  const affectedUsers = input.subject?.kind === 'group' ? 5 : input.subject ? 1 : 0;
  return { toolCount: covered.length, byRisk: countByRisk(covered), affectedUsers };
}

export const SAMPLE_FIELDS: FieldSpec[] = [
  {
    name: 'baseUrl',
    kind: 'url',
    label: 'Base URL',
    description: 'Address of the Proxmox VE API, without a path.',
    placeholder: 'https://pve.example.test:8006',
    required: true,
    secret: false,
  },
  {
    name: 'tokenId',
    kind: 'string',
    label: 'API token ID',
    placeholder: 'svc-mcp@pve!gateway',
    required: true,
    secret: false,
  },
  {
    name: 'tokenSecret',
    kind: 'string',
    label: 'API token secret',
    description: 'Stored encrypted and never shown again.',
    required: true,
    secret: true,
  },
  {
    name: 'timeoutSeconds',
    kind: 'number',
    label: 'Request timeout (seconds)',
    required: false,
    secret: false,
    default: 30,
  },
  {
    name: 'realm',
    kind: 'enum',
    label: 'Default realm',
    required: true,
    secret: false,
    default: 'pam',
    options: [
      { value: 'pam', label: 'Linux PAM' },
      { value: 'pve', label: 'Proxmox VE' },
    ],
  },
  {
    name: 'readOnlyHint',
    kind: 'boolean',
    label: 'Mark server read-only in the client',
    description: 'Only affects the hint sent to MCP clients; grants still decide.',
    required: false,
    secret: false,
  },
];

export const PROBE_RUNNING: ProbeStep[] = [
  { id: 'dns_tcp', status: 'ok', message: 'Resolved pve.example.test, connected in 14 ms' },
  { id: 'tls', status: 'running' },
  { id: 'auth', status: 'pending' },
  { id: 'privileges', status: 'pending' },
  { id: 'version', status: 'pending' },
];

export const PROBE_TLS_FAILED: ProbeStep[] = [
  { id: 'dns_tcp', status: 'ok', message: 'Resolved pve.example.test, connected in 14 ms' },
  {
    id: 'tls',
    status: 'failed',
    message: 'Certificate is not trusted: self-signed certificate',
  },
  { id: 'auth', status: 'skipped' },
  { id: 'privileges', status: 'skipped' },
  { id: 'version', status: 'skipped' },
];

export const PROBE_OK: ProbeStep[] = [
  { id: 'dns_tcp', status: 'ok', message: 'Connected in 14 ms' },
  { id: 'tls', status: 'ok', message: 'Certificate valid until 2027-03-02' },
  { id: 'auth', status: 'ok', message: 'Authenticated as svc-mcp@pve!gateway' },
  { id: 'privileges', status: 'ok', message: 'VM.Audit, VM.PowerMgmt, Sys.Audit' },
  { id: 'version', status: 'ok', message: 'Proxmox VE 9.0.3' },
];

export const SAMPLE_CERTIFICATE: ProbeCertificate = {
  issuer: 'CN=pve.example.test, O=Example Lab',
  subject: 'CN=pve.example.test',
  validTo: '2027-03-02',
  fingerprintSha256: '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0',
};
