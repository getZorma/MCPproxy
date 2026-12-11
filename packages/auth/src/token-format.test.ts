import { describe, expect, it } from 'vitest';
import { parseBearer } from './principal.ts';
import {
  formatToken,
  generateToken,
  hashTokenSecret,
  PAT_LENGTH,
  parseToken,
} from './token-format.ts';

describe('personal access token format', () => {
  it('generates tokens of the documented shape', () => {
    const t = generateToken();
    expect(t.plaintext).toHaveLength(PAT_LENGTH);
    expect(t.plaintext).toMatch(/^zmcp_pat_[A-Za-z0-9_-]{24}_[A-Za-z0-9_-]{43}$/);
    expect(parseToken(t.plaintext)).toEqual({ publicId: t.publicId, secret: t.secret });
    expect(t.secretSha256.equals(hashTokenSecret(t.secret))).toBe(true);
    expect(parseBearer(`Bearer ${t.plaintext}`)).toBe(t.plaintext);
  });

  it('parses by fixed offsets even when both parts contain underscores', () => {
    const publicId = '_abc_def_ghi_jkl_mno_pq_';
    const secret = '_'.repeat(20) + 'A'.repeat(22) + '_';
    const token = formatToken(publicId, secret);
    expect(parseToken(token)).toEqual({ publicId, secret });
  });

  it.each([
    ['empty', ''],
    ['wrong prefix', 'zmcp_xyz_' + 'a'.repeat(24) + '_' + 'b'.repeat(43)],
    ['too short', 'zmcp_pat_' + 'a'.repeat(24) + '_' + 'b'.repeat(42)],
    ['too long', 'zmcp_pat_' + 'a'.repeat(24) + '_' + 'b'.repeat(44)],
    ['no separator', 'zmcp_pat_' + 'a'.repeat(24) + '-' + 'b'.repeat(43)],
    ['bad characters', 'zmcp_pat_' + 'a'.repeat(23) + '.' + '_' + 'b'.repeat(43)],
    ['padding', 'zmcp_pat_' + 'a'.repeat(24) + '_' + 'b'.repeat(42) + '='],
  ])('rejects %s', (_name, token) => {
    expect(parseToken(token)).toBeNull();
  });
});
