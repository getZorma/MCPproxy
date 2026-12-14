import type { ProbeResult } from '@zorma/connector-sdk';
import { describe, expect, it } from 'vitest';
import { toProbeView } from './probe.ts';

const statuses = (result: ProbeResult) => toProbeView(result).steps.map((s) => s.status);
const FP = 'ab'.repeat(32);

describe('toProbeView', () => {
  it('shows a passed test with facts, warnings and capability summary', () => {
    const view = toProbeView({
      ok: true,
      version: '9.0.3',
      message: 'Connected',
      steps: [{ name: 'version', status: 'ok' }],
      warnings: [{ code: 'over_privileged', message: 'The token can do too much' }],
      capabilities: [
        { tool: 'a', status: 'allowed' },
        { tool: 'b', status: 'denied', missing: ['VM.PowerMgmt'] },
      ],
      facts: { node_count: 3, quorate: true, cluster_name: null },
    });
    expect(view.ok).toBe(true);
    expect(view.steps.every((s) => s.status === 'ok')).toBe(true);
    expect(view.steps.find((s) => s.id === 'privileges')?.message).toBe(
      'The token can use 1 of 2 tools',
    );
    expect(view.steps.find((s) => s.id === 'version')?.message).toBe('Version 9.0.3');
    expect(view.facts).toEqual([
      { label: 'Node count', value: '3' },
      { label: 'Quorate', value: 'yes' },
    ]);
    expect(view.warnings).toHaveLength(1);
    expect(view.capabilities[1]).toEqual({
      tool: 'b',
      status: 'denied',
      missing: ['VM.PowerMgmt'],
    });
  });

  it('marks the rows of an unreachable server', () => {
    expect(statuses({ ok: false, kind: 'network', message: 'ECONNREFUSED' })).toEqual([
      'failed',
      'skipped',
      'skipped',
      'skipped',
      'skipped',
    ]);
    expect(statuses({ ok: false, kind: 'timeout', message: 'slow' })[0]).toBe('failed');
  });

  it('carries the presented certificate of a TLS failure', () => {
    const view = toProbeView({
      ok: false,
      kind: 'tls',
      message: 'self-signed certificate. Presented certificate: issuer "CN=pve", SHA-256 AB.',
      observedFingerprintSha256: FP,
      certificate: {
        fingerprintSha256: FP,
        subject: 'CN=pve',
        issuer: 'CN=pve',
        validFrom: '2026-01-01T00:00:00.000Z',
        validTo: '2027-01-01T00:00:00.000Z',
        selfIssued: true,
      },
    });
    expect(view.tlsFailure).toBe(true);
    expect(view.steps.map((s) => s.status)).toEqual([
      'ok',
      'failed',
      'skipped',
      'skipped',
      'skipped',
    ]);
    expect(view.steps[1]?.message).toBe('self-signed certificate.');
    expect(view.certificate).toEqual({
      issuer: 'CN=pve',
      subject: 'CN=pve',
      fingerprintSha256: FP,
      validTo: '2027-01-01',
    });
    expect(view.observedFingerprintSha256).toBe(FP);
  });

  it('blames authentication or privileges depending on the failed step', () => {
    expect(statuses({ ok: false, kind: 'auth', message: '401' })).toEqual([
      'ok',
      'ok',
      'failed',
      'skipped',
      'skipped',
    ]);
    expect(
      statuses({
        ok: false,
        kind: 'auth',
        message: '403',
        steps: [
          { name: 'version', status: 'ok' },
          { name: 'permissions', status: 'failed' },
        ],
      }),
    ).toEqual(['ok', 'ok', 'ok', 'failed', 'ok']);
  });

  it('puts an unexpected failure on the version row', () => {
    expect(statuses({ ok: false, kind: 'unexpected', message: 'HTTP 500' })).toEqual([
      'ok',
      'ok',
      'skipped',
      'skipped',
      'failed',
    ]);
  });

  it('says so when verification is off', () => {
    const view = toProbeView({
      ok: true,
      warnings: [{ code: 'tls_insecure', message: 'off' }],
    });
    expect(view.steps[1]?.message).toBe('Not verified (insecure mode)');
  });
});

describe('toProbeView for a remote MCP server', () => {
  it('reads the handshake as a pass: facts, no privilege row', () => {
    const view = toProbeView({
      ok: true,
      version: '1.4.0',
      message: 'Connected to Notes 1.4.0 (MCP 2025-11-25); it offers 12 tools.',
      steps: [
        { name: 'initialize', status: 'ok' },
        { name: 'tools', status: 'ok' },
      ],
      facts: {
        auth: 'token',
        server_name: 'Notes',
        server_version: '1.4.0',
        protocol_version: '2025-11-25',
        tools: 12,
      },
    });
    expect(view.steps.map((s) => s.status)).toEqual(['ok', 'ok', 'ok', 'skipped', 'ok']);
    expect(view.steps.find((s) => s.id === 'version')?.message).toBe('Notes 1.4.0');
    expect(view.steps.find((s) => s.id === 'privileges')?.message).toContain('remote server');
    expect(view.facts).toEqual([
      { label: 'Authentication', value: 'Access token' },
      { label: 'Server', value: 'Notes' },
      { label: 'Version', value: '1.4.0' },
      { label: 'MCP protocol', value: '2025-11-25' },
      { label: 'Tools offered', value: '12' },
    ]);
  });

  it('leaves the credential rows open while an OAuth server waits for its authorization', () => {
    const view = toProbeView({
      ok: true,
      message: 'The MCP endpoint is reachable; authorize after creating the server.',
      steps: [
        { name: 'reachability', status: 'ok' },
        { name: 'tools', status: 'skipped' },
      ],
      warnings: [{ code: 'authorization_pending', message: 'Authorize after creating.' }],
      facts: { auth: 'oauth', authorization: 'required' },
    });
    expect(view.ok).toBe(true);
    expect(view.steps.map((s) => s.status)).toEqual(['ok', 'ok', 'skipped', 'skipped', 'skipped']);
    expect(view.steps.find((s) => s.id === 'auth')?.message).toContain('authorized');
    expect(view.facts).toEqual([
      { label: 'Authentication', value: 'OAuth 2' },
      { label: 'Authorization', value: 'Required by the server' },
    ]);
    expect(view.warnings.map((w) => w.code)).toEqual(['authorization_pending']);
  });

  it('fails the authentication row when the server rejects the credential', () => {
    expect(
      statuses({
        ok: false,
        kind: 'auth',
        message: 'The server rejected the credential (HTTP 401).',
        steps: [
          { name: 'initialize', status: 'failed' },
          { name: 'tools', status: 'skipped' },
        ],
      }),
    ).toEqual(['ok', 'ok', 'failed', 'skipped', 'skipped']);
  });
});
