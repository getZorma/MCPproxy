import { describe, expect, it } from 'vitest';
import { qrPath } from './qr.ts';

describe('qrPath', () => {
  const uri = 'otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&issuer=Example';

  it('is deterministic and has a quiet zone', () => {
    const a = qrPath(uri);
    expect(qrPath(uri)).toEqual(a);
    // Version 1 is 21 modules wide; the otpauth URI needs a larger symbol plus 2 * 4 border.
    expect(a.size).toBeGreaterThan(21 + 8);
    expect(a.d.startsWith('M')).toBe(true);
  });

  it('only draws inside the symbol, never in the quiet zone', () => {
    const { size, d } = qrPath(uri, 4);
    const rects = [...d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)];
    expect(rects.length).toBeGreaterThan(0);
    for (const [, x, y, w] of rects) {
      expect(Number(x)).toBeGreaterThanOrEqual(4);
      expect(Number(y)).toBeGreaterThanOrEqual(4);
      expect(Number(x) + Number(w)).toBeLessThanOrEqual(size - 4);
      expect(Number(y) + 1).toBeLessThanOrEqual(size - 4);
    }
  });

  it('encodes different inputs differently', () => {
    expect(qrPath(`${uri}1`).d).not.toBe(qrPath(`${uri}2`).d);
  });
});
