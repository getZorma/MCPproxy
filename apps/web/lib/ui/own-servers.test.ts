import { describe, expect, it } from 'vitest';
import {
  OWN_SLUG_PREFIX_MAX,
  creationState,
  ownSlugPrefixSchema,
  slugPrefixFromName,
  slugPrefixProblem,
  slugPreview,
  targetHint,
  type OwnServerLimits,
} from './own-servers.ts';

const limits: OwnServerLimits = {
  enabled: true,
  maxPerUser: 3,
  used: 1,
  allowPrivateTargets: false,
};

describe('creationState', () => {
  it('allows creating below the limit and says how many are used', () => {
    expect(creationState(limits)).toEqual({
      canCreate: true,
      summary: 'You have 1 of 3 personal servers.',
    });
  });

  it('explains when an administrator switched the feature off', () => {
    const state = creationState({ ...limits, enabled: false });
    expect(state.canCreate).toBe(false);
    if (state.canCreate) return;
    expect(state.reason).toBe('disabled');
    expect(state.message).toMatch(/keep working/);
  });

  it('explains when the personal limit is used up', () => {
    const state = creationState({ ...limits, used: 3 });
    expect(state).toMatchObject({ canCreate: false, reason: 'quota' });
    if (state.canCreate) return;
    expect(state.message).toContain('at most 3 servers');
    expect(creationState({ ...limits, maxPerUser: 1, used: 1 })).toMatchObject({
      message: expect.stringContaining('at most 1 server of'),
    });
  });

  it('treats "switched off" as more important than the quota', () => {
    expect(creationState({ ...limits, enabled: false, used: 9 })).toMatchObject({
      reason: 'disabled',
    });
  });
});

describe('slug prefix', () => {
  it('is derived from the name within the prefix limit', () => {
    expect(slugPrefixFromName('My home lab')).toBe('my-home-lab');
    const long = slugPrefixFromName('a'.repeat(30) + ' ' + 'b'.repeat(30));
    expect(long.length).toBeLessThanOrEqual(OWN_SLUG_PREFIX_MAX);
    expect(long.endsWith('-')).toBe(false);
  });

  it('may be empty, but must be a valid slug otherwise', () => {
    expect(slugPrefixProblem('')).toBeNull();
    expect(slugPrefixProblem('pve')).toBeNull();
    expect(slugPrefixProblem('x')).toBeNull();
    expect(slugPrefixProblem('Bad Slug')).toMatch(/lower-case/);
    expect(slugPrefixProblem('a--b')).toMatch(/single hyphens/);
    expect(slugPrefixProblem('a'.repeat(OWN_SLUG_PREFIX_MAX + 1))).toMatch(/at most/);
  });

  it('previews the endpoint with the random suffix', () => {
    expect(slugPreview('pve', 'proxmox')).toBe('pve-xxxxxxxx');
    expect(slugPreview('', 'proxmox')).toBe('proxmox-xxxxxxxx');
  });

  it('is accepted by the action schema exactly when the UI accepts it', () => {
    for (const prefix of ['', 'pve', 'my-lab', 'Bad Slug', 'a--b', '-a', 'a'.repeat(40)]) {
      expect(ownSlugPrefixSchema.safeParse(prefix).success, prefix).toBe(
        slugPrefixProblem(prefix) === null,
      );
    }
    expect(ownSlugPrefixSchema.safeParse(undefined).success).toBe(true);
  });
});

describe('targetHint', () => {
  it('mentions the address rule only while private targets are refused', () => {
    expect(targetHint({ allowPrivateTargets: false })).toMatch(/public address/);
    expect(targetHint({ allowPrivateTargets: true })).toBeNull();
  });
});
