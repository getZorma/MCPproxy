import { afterEach, describe, expect, it } from 'vitest';
import type { ProbeResult } from '@zorma/connector-sdk';
import { paperlessConnector } from './index.ts';
import { capabilityMatrix, permissionSet } from './permissions.ts';
import {
  ALL_PERMISSIONS,
  fakeInstance,
  READER_PERMISSIONS,
  startFakePaperless,
} from './testing.ts';
import type { FakePaperless, FakePaperlessOptions } from './testing.ts';

let fake: FakePaperless;
afterEach(async () => {
  await fake.close();
});

async function probeWith(
  opts: FakePaperlessOptions = {},
  mode: Parameters<typeof fakeInstance>[1] = 'custom_ca',
  secrets?: { apiToken: string },
  setup?: (f: FakePaperless) => void,
): Promise<ProbeResult> {
  fake = await startFakePaperless(opts);
  setup?.(fake);
  const inst = fakeInstance(fake, mode);
  const client = await paperlessConnector.createClient(
    inst.config,
    secrets ?? inst.secrets,
    inst.tls,
  );
  try {
    return await paperlessConnector.testConnection(client, AbortSignal.timeout(10_000));
  } finally {
    await paperlessConnector.disposeClient!(client);
  }
}

describe('testConnection', () => {
  it('runs all steps and reports version, user, counts and capabilities', async () => {
    const r = await probeWith();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.version).toBe('2.20.1');
    expect(r.steps!.map((s) => [s.name, s.status])).toEqual([
      ['authentication', 'ok'],
      ['statistics', 'ok'],
    ]);
    expect(r.facts).toMatchObject({
      paperless_version: '2.20.1',
      user: 'mcp-gateway',
      superuser: false,
      documents_total: 3,
      documents_inbox: 1,
    });
    expect(r.certificate?.fingerprintSha256).toBe(fake.fingerprintSha256);
    const byTool = Object.fromEntries(r.capabilities!.map((c) => [c.tool, c.status]));
    expect(byTool.paperless_document_search).toBe('allowed');
    expect(byTool.paperless_document_update).toBe('allowed');
    expect(byTool.paperless_document_delete).toBe('denied');
    expect(byTool.paperless_metadata_delete).toBe('denied');
    expect(r.message).toContain('Paperless-ngx 2.20.1');
  });

  it('shows a reader as unable to change anything', async () => {
    const r = await probeWith({ permissions: READER_PERMISSIONS });
    if (!r.ok) throw new Error(r.message);
    const byTool = Object.fromEntries(r.capabilities!.map((c) => [c.tool, c.status]));
    expect(byTool.paperless_document_get).toBe('allowed');
    expect(byTool.paperless_document_update).toBe('denied');
    expect(byTool.paperless_document_upload).toBe('denied');
    expect(byTool.paperless_metadata_create).toBe('denied');
    // verified against Paperless-ngx 3.6: suggestions need only view access, tasks their own permission
    expect(byTool.paperless_document_suggestions).toBe('allowed');
    expect(byTool.paperless_task_list).toBe('allowed');
  });

  it('still connects when the user may not read the user settings', async () => {
    const r = await probeWith({
      permissions: READER_PERMISSIONS.filter((p) => p !== 'view_uisettings'),
    });
    if (!r.ok) throw new Error(r.message);
    expect(r.capabilities).toBeUndefined();
    expect(r.version).toBe('2.20.1');
    expect(r.warnings!.map((w) => w.code)).toContain('permissions_unreadable');
    expect(r.facts).toMatchObject({ user: null, superuser: null, documents_total: 3 });
    expect(r.steps!.map((s) => [s.name, s.status])).toEqual([
      ['authentication', 'ok'],
      ['statistics', 'ok'],
    ]);
  });

  it('warns about a superuser token and lists every tool as allowed', async () => {
    const r = await probeWith({ superuser: true });
    if (!r.ok) throw new Error(r.message);
    expect(r.warnings!.map((w) => w.code)).toContain('superuser_token');
    expect(r.capabilities!.every((c) => c.status === 'allowed')).toBe(true);
  });

  it('warns about a staff user', async () => {
    const r = await probeWith({ staff: true });
    if (!r.ok) throw new Error(r.message);
    expect(r.warnings!.map((w) => w.code)).toContain('staff_token');
  });

  it('warns when TLS verification is off', async () => {
    const r = await probeWith({}, 'insecure');
    if (!r.ok) throw new Error(r.message);
    expect(r.warnings!.map((w) => w.code)).toContain('tls_insecure');
  });

  it('keeps going when statistics fail', async () => {
    const r = await probeWith({}, 'custom_ca', undefined, (f) =>
      f.injectError({ path: '/api/statistics/', status: 403, times: Infinity }),
    );
    if (!r.ok) throw new Error(r.message);
    expect(r.steps!.find((s) => s.name === 'statistics')?.status).toBe('failed');
    expect(r.warnings!.map((w) => w.code)).toContain('statistics_unavailable');
  });

  it('fails with kind auth for a wrong token', async () => {
    const r = await probeWith({}, 'custom_ca', { apiToken: 'definitely-not-the-token-1' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe('auth');
    expect(r.steps!.map((s) => s.status)).toEqual(['failed', 'skipped']);
  });

  it('fails with a clear message when the server does not speak API version 9', async () => {
    const r = await probeWith({ supportedApiVersions: [10] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe('unexpected');
    expect(r.message).toContain('version 9');
  });

  it('fails with kind tls and the presented certificate when the CA is not trusted', async () => {
    const r = await probeWith({}, 'system');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe('tls');
    expect(r.observedFingerprintSha256).toBe(fake.fingerprintSha256);
  });

  it('accepts a pinned certificate', async () => {
    const r = await probeWith({}, 'pinned');
    expect(r.ok).toBe(true);
  });
});

describe('capabilityMatrix', () => {
  const names = ['paperless_metadata_list', 'paperless_metadata_delete', 'paperless_statistics'];
  it('marks a tool partial when only some kinds are allowed', () => {
    const held = permissionSet([
      'documents.view_tag',
      'view_correspondent',
      'view_documenttype',
      'view_storagepath',
    ]);
    const m = Object.fromEntries(capabilityMatrix(held, false, names).map((c) => [c.tool, c]));
    expect(m.paperless_metadata_list).toMatchObject({
      status: 'partial',
      missing: ['view_customfield'],
    });
    expect(m.paperless_metadata_delete?.status).toBe('denied');
    expect(m.paperless_statistics?.status).toBe('allowed');
  });

  it('allows deletes with the delete permissions', () => {
    const m = capabilityMatrix(permissionSet(ALL_PERMISSIONS), false, names);
    expect(m.every((c) => c.status === 'allowed')).toBe(true);
  });
});
