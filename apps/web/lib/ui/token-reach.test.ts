import { describe, expect, it } from 'vitest';
import { blockedPassthroughNames, capBlocksPassthrough } from './token-reach.ts';

const servers = [
  { id: 'a', name: 'Lab', passthrough: false },
  { id: 'b', name: 'Remote', passthrough: true },
  { id: 'c', name: 'Other remote', passthrough: true },
];

describe('capBlocksPassthrough', () => {
  it('blocks below destructive only', () => {
    expect(capBlocksPassthrough('read')).toBe(true);
    expect(capBlocksPassthrough('write')).toBe(true);
    expect(capBlocksPassthrough('destructive')).toBe(false);
    expect(capBlocksPassthrough(null)).toBe(false);
  });
});

describe('blockedPassthroughNames', () => {
  it('lists every passed-through server for a token without a server list', () => {
    expect(blockedPassthroughNames({ maxRisk: 'write', instanceIds: null }, servers)).toEqual([
      'Remote',
      'Other remote',
    ]);
  });

  it('limits itself to the token allow-list', () => {
    expect(blockedPassthroughNames({ maxRisk: 'read', instanceIds: ['a', 'c'] }, servers)).toEqual([
      'Other remote',
    ]);
  });

  it('lists nothing when the limit is no obstacle', () => {
    expect(blockedPassthroughNames({ maxRisk: null, instanceIds: null }, servers)).toEqual([]);
    expect(blockedPassthroughNames({ maxRisk: 'destructive', instanceIds: null }, servers)).toEqual(
      [],
    );
  });
});
