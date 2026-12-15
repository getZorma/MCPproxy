import { createSocket, type Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { newId, type GrantId, type InstanceId, type UserId } from '@zorma/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryAuditSink, type ToolCallEvent } from '../audit.ts';
import { systemActor } from '../actor.ts';
import {
  formatToolCallSyslog,
  SyslogMirrorAuditSink,
  truncateUtf8,
  UdpSyslogSender,
  type SyslogFormatOptions,
} from './syslog.ts';

const userId = '0191a5c0-0000-7000-8000-000000000001' as UserId;
const instanceId = '0191a5c0-0000-7000-8000-000000000002' as InstanceId;

function toolCallEvent(overrides: Partial<ToolCallEvent> = {}): ToolCallEvent {
  return {
    requestId: 'req-1',
    userId,
    username: 'alice',
    tokenId: null,
    sourceIp: '203.0.113.7',
    clientName: 'test-client',
    instanceId,
    instanceSlug: 'pve-main',
    instanceOwnerId: null,
    toolName: 'pve_guest_list',
    risk: 'read',
    decision: 'allow',
    denyReason: null,
    matchedGrantIds: [],
    argsRedacted: null,
    argsSha256: Buffer.alloc(32, 1),
    outcome: 'ok',
    upstreamStatus: 200,
    durationMs: 12,
    resultBytes: 345,
    ...overrides,
  };
}

const options: SyslogFormatOptions = {
  facility: 'local0',
  appName: 'zorma',
  hostname: 'mcp.example.com',
  procId: 42,
  timestamp: new Date('2026-12-15T10:11:12.345Z'),
};

/** The SD-PARAMs of a formatted line, unescaped. */
function params(line: string): Record<string, string> {
  const sd = /\[mcp@32473 ((?:[^\]\\]|\\.)*)\]/.exec(line)?.[1] ?? '';
  const result: Record<string, string> = {};
  for (const match of sd.matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) {
    result[match[1]!] = match[2]!.replace(/\\(["\\\]])/g, '$1');
  }
  return result;
}

describe('formatToolCallSyslog', () => {
  it('writes an RFC 5424 line with structured data and a readable message', () => {
    expect(formatToolCallSyslog(toolCallEvent(), options)).toBe(
      '<134>1 2026-12-15T10:11:12.345Z mcp.example.com zorma 42 tool_call ' +
        `[mcp@32473 requestId="req-1" decision="allow" outcome="ok" user="alice" userId="${userId}" ` +
        `sourceIp="203.0.113.7" client="test-client" instance="pve-main" instanceId="${instanceId}" ` +
        'tool="pve_guest_list" risk="read" upstreamStatus="200" durationMs="12" resultBytes="345" ' +
        `argsSha256="${'01'.repeat(32)}"] ` +
        'tools/call pve-main/pve_guest_list by alice from 203.0.113.7: ok in 12 ms',
    );
  });

  it('maps facility and severity: warning for denials, notice for failed calls', () => {
    const denied = toolCallEvent({
      decision: 'deny',
      denyReason: 'no_grant',
      outcome: 'not_executed',
      durationMs: null,
    });
    // authpriv (10) * 8 + warning (4)
    const line = formatToolCallSyslog(denied, { ...options, facility: 'authpriv' });
    expect(line.startsWith('<84>1 ')).toBe(true);
    expect(params(line)).toMatchObject({ decision: 'deny', denyReason: 'no_grant' });
    expect(line.endsWith(': denied (no_grant)')).toBe(true);
    // local0 (16) * 8 + notice (5)
    expect(formatToolCallSyslog(toolCallEvent({ outcome: 'timeout' }), options)).toMatch(
      /^<133>1 /,
    );
  });

  it('records unauthenticated callers and lists matched grants', () => {
    const grants = [newId<GrantId>(), newId<GrantId>()];
    const line = formatToolCallSyslog(
      toolCallEvent({ username: '', userId: null, matchedGrantIds: grants }),
      options,
    );
    expect(params(line).user).toBeUndefined();
    expect(params(line).matchedGrantIds).toBe(grants.join(','));
    expect(line).toContain('by unauthenticated caller');
  });

  it('escapes quotes, backslashes and brackets, and neutralises line breaks', () => {
    const tool = 'evil"]\\ tool\nFAKE <13>1 line\u2028x';
    const line = formatToolCallSyslog(toolCallEvent({ toolName: tool, clientName: ']' }), options);
    expect(line).not.toMatch(/[\n\r\u2028]/);
    expect(params(line).tool).toBe('evil"]\\ tool\uFFFDFAKE <13>1 line\uFFFDx');
    expect(params(line).client).toBe(']');
  });

  it('keeps header fields printable ASCII', () => {
    const line = formatToolCallSyslog(toolCallEvent(), { ...options, hostname: 'hôst name' });
    expect(line.split(' ')[2]).toBe('h_st_name');
  });

  it('sends the arguments the event has, redacted again', () => {
    const event = toolCallEvent({ argsRedacted: { node: 'pve1', password: 'hunter2' } });
    const args = params(formatToolCallSyslog(event, options)).args!;
    expect(JSON.parse(args)).toEqual({ node: 'pve1', password: '[REDACTED]' });
    // `audit.record_tool_arguments` off: the switch removed them, the hash stays.
    const without = params(formatToolCallSyslog(toolCallEvent({ argsRedacted: null }), options));
    expect(without.args).toBeUndefined();
    expect(without.argsSha256).toBe('01'.repeat(32));
  });

  it('cuts long arguments to the size limit and marks them', () => {
    const event = toolCallEvent({ argsRedacted: { text: '"ä]'.repeat(2000) } });
    const line = formatToolCallSyslog(event, { ...options, maxBytes: 1024 });
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(1024);
    expect(Buffer.byteLength(line)).toBeGreaterThan(1000);
    expect(params(line)).toMatchObject({ argsTruncated: 'true', tool: 'pve_guest_list' });
    expect(params(line).args!.startsWith('{"text":"\\"ä]')).toBe(true);
    expect(line.endsWith('ok in 12 ms')).toBe(true);
  });
});

describe('truncateUtf8', () => {
  it('never splits a character', () => {
    expect(truncateUtf8('aäb', 2)).toBe('a');
    expect(truncateUtf8('aäb', 3)).toBe('aä');
    expect(truncateUtf8('a😀', 4)).toBe('a');
    expect(truncateUtf8('abc', 10)).toBe('abc');
    expect(truncateUtf8('abc', 0)).toBe('');
  });
});

describe('UdpSyslogSender', () => {
  let receiver: Socket | undefined;
  let sender: UdpSyslogSender | undefined;
  afterEach(() => {
    sender?.close();
    receiver?.close();
    receiver = sender = undefined;
  });

  async function listen(
    address = '127.0.0.1',
  ): Promise<{ port: number; next: () => Promise<string> }> {
    const socket = createSocket(address.includes(':') ? 'udp6' : 'udp4');
    receiver = socket;
    const queue: string[] = [];
    const waiting: ((line: string) => void)[] = [];
    socket.on('message', (data) => {
      const line = data.toString('utf8');
      const resolve = waiting.shift();
      if (resolve) resolve(line);
      else queue.push(line);
    });
    await new Promise<void>((resolve) => socket.bind(0, address, resolve));
    return {
      port: socket.address().port,
      next: () =>
        queue.length > 0
          ? Promise.resolve(queue.shift()!)
          : new Promise((resolve) => waiting.push(resolve)),
    };
  }

  it('delivers datagrams to an IP address', async () => {
    const { port, next } = await listen();
    sender = new UdpSyslogSender({ host: '127.0.0.1', port });
    sender.send('first ä');
    sender.send('second');
    expect(await next()).toBe('first ä');
    expect(await next()).toBe('second');
    await vi.waitFor(() => expect(sender!.sent).toBe(2));
  });

  it('resolves a host name', async () => {
    // Wherever `localhost` points on this machine (127.0.0.1 or ::1).
    const { address } = await lookup('localhost');
    const { port, next } = await listen(address);
    sender = new UdpSyslogSender({ host: 'localhost', port });
    sender.send('by name');
    expect(await next()).toBe('by name');
  });

  it('counts failures and warns at most once per interval', async () => {
    const warn = vi.fn();
    sender = new UdpSyslogSender({
      host: 'name-that-does-not-resolve.invalid',
      port: 514,
      logger: { warn },
    });
    sender.send('a');
    sender.send('b');
    await vi.waitFor(() => expect(sender!.failed).toBe(2), { timeout: 10_000 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![1]).toMatchObject({
      host: 'name-that-does-not-resolve.invalid',
      port: 514,
    });
  });

  it('drops messages after close', () => {
    sender = new UdpSyslogSender({ host: '127.0.0.1', port: 9 });
    sender.close();
    expect(() => sender!.send('late')).not.toThrow();
  });
});

describe('SyslogMirrorAuditSink', () => {
  it('mirrors tool calls and still writes them to the inner sink', async () => {
    const inner = new MemoryAuditSink();
    const sent: string[] = [];
    const sink = new SyslogMirrorAuditSink(inner, { send: (line) => sent.push(line) }, options);
    const event = toolCallEvent();
    await sink.recordToolCall(event);
    expect(inner.toolCalls).toEqual([event]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('tool="pve_guest_list"');
  });

  it('never lets a broken transport reach the caller', async () => {
    const inner = new MemoryAuditSink();
    const sink = new SyslogMirrorAuditSink(
      inner,
      {
        send: () => {
          throw new Error('boom');
        },
      },
      options,
    );
    await expect(sink.recordToolCall(toolCallEvent())).resolves.toBeUndefined();
    expect(inner.toolCalls).toHaveLength(1);
  });

  it('passes admin events through without mirroring them', async () => {
    const inner = new MemoryAuditSink();
    const send = vi.fn();
    const sink = new SyslogMirrorAuditSink(inner, { send }, options);
    await sink.recordAdminEvent({
      actor: systemActor('test'),
      action: 'settings.update',
      targetType: 'setting',
      targetId: null,
      targetLabel: null,
      diff: null,
    });
    expect(inner.adminEvents).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });
});
