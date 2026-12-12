import { describe, expect, it } from 'vitest';
import { slugFromName, slugProblem } from './slug.ts';

describe('slugFromName', () => {
  it('joins words with single hyphens', () => {
    expect(slugFromName('Lab cluster 2')).toBe('lab-cluster-2');
    expect(slugFromName('  --PVE / Prod--  ')).toBe('pve-prod');
  });
  it('drops accents and symbols', () => {
    expect(slugFromName('Über-Cluster ✓')).toBe('uber-cluster');
  });
  it('cuts at 48 characters without a trailing hyphen', () => {
    const slug = slugFromName(`${'a'.repeat(47)} b`);
    expect(slug.length).toBeLessThanOrEqual(48);
    expect(slug.endsWith('-')).toBe(false);
  });
});

describe('slugProblem', () => {
  it('accepts a valid slug', () => expect(slugProblem('proxmox-1')).toBeNull());
  it('rejects bad length and characters', () => {
    expect(slugProblem('ab')).toMatch(/3 to 48/);
    expect(slugProblem('a'.repeat(49))).toMatch(/3 to 48/);
    expect(slugProblem('Lab_1')).toMatch(/lower-case/);
    expect(slugProblem('a--b')).toMatch(/lower-case/);
  });
  it('reserves the wizard route', () => expect(slugProblem('new')).toMatch(/reserved/));
});
