import { describe, expect, it } from 'vitest';
import { clientIp } from './client-ip.ts';

const h = (init: Record<string, string>) => new Headers(init);

describe('clientIp', () => {
  it('takes the Nth entry from the right', () => {
    expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7' }), 1)).toBe('203.0.113.7');
    expect(clientIp(h({ 'x-forwarded-for': '198.51.100.1, 203.0.113.7' }), 1)).toBe('203.0.113.7');
    expect(clientIp(h({ 'x-forwarded-for': '198.51.100.1, 203.0.113.7' }), 2)).toBe('198.51.100.1');
    expect(clientIp(h({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3, 4.4.4.4' }), 3)).toBe(
      '2.2.2.2',
    );
  });

  describe('spoofing', () => {
    it('ignores a forged leftmost entry when the proxy appended the real peer', () => {
      expect(clientIp(h({ 'x-forwarded-for': '10.0.0.1, 203.0.113.7' }), 1)).toBe('203.0.113.7');
      expect(clientIp(h({ 'x-forwarded-for': '127.0.0.1, 10.0.0.1, 203.0.113.7' }), 1)).toBe(
        '203.0.113.7',
      );
    });

    it('returns null when there are fewer entries than trusted hops', () => {
      expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7' }), 2)).toBeNull();
    });

    it('returns null for hops = 0, however convincing the headers look', () => {
      expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7' }), 0)).toBeNull();
    });

    it('rejects invalid hop counts', () => {
      for (const hops of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7' }), hops)).toBeNull();
      }
    });

    it('does not fall back to other headers', () => {
      for (const name of [
        'x-real-ip',
        'forwarded',
        'x-client-ip',
        'cf-connecting-ip',
        'true-client-ip',
        'x-forwarded',
      ]) {
        expect(clientIp(h({ [name]: '203.0.113.7' }), 1)).toBeNull();
      }
      expect(clientIp(h({ 'x-real-ip': '9.9.9.9', forwarded: 'for=8.8.8.8' }), 1)).toBeNull();
      expect(
        clientIp(
          h({ 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '9.9.9.9', forwarded: 'for=8.8.8.8' }),
          1,
        ),
      ).toBe('203.0.113.7');
    });

    it('returns null instead of skipping a garbage entry', () => {
      expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7, unknown' }), 1)).toBeNull();
      expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7, ' }), 1)).toBeNull();
      expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7, 1.2.3.4; evil' }), 1)).toBeNull();
      expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7, 1.2.3.4 1.2.3.5' }), 1)).toBeNull();
      expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7, 0x7f.1' }), 1)).toBeNull();
      expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7, fe80::1%eth0' }), 1)).toBeNull();
    });

    it('returns null for an oversized header', () => {
      expect(clientIp(h({ 'x-forwarded-for': `${'1.1.1.1, '.repeat(400)}2.2.2.2` }), 1)).toBeNull();
    });

    it('treats repeated header lines as one comma-joined list', () => {
      const headers = new Headers();
      headers.append('x-forwarded-for', '10.0.0.1');
      headers.append('x-forwarded-for', '203.0.113.7');
      expect(clientIp(headers, 1)).toBe('203.0.113.7');
      expect(clientIp(headers, 2)).toBe('10.0.0.1');
    });
  });

  it('returns null without the header', () => {
    expect(clientIp(h({}), 1)).toBeNull();
    expect(clientIp(h({ 'x-forwarded-for': '' }), 1)).toBeNull();
  });

  it('normalises the result', () => {
    expect(clientIp(h({ 'x-forwarded-for': '2001:DB8:0:0:0:0:0:1' }), 1)).toBe('2001:db8::1');
    expect(clientIp(h({ 'x-forwarded-for': '::ffff:203.0.113.7' }), 1)).toBe('203.0.113.7');
    expect(clientIp(h({ 'x-forwarded-for': '  203.0.113.7  ' }), 1)).toBe('203.0.113.7');
  });

  it('accepts brackets and ports that some proxies add', () => {
    expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7:51234' }), 1)).toBe('203.0.113.7');
    expect(clientIp(h({ 'x-forwarded-for': '[2001:db8::1]:51234' }), 1)).toBe('2001:db8::1');
    expect(clientIp(h({ 'x-forwarded-for': '[2001:db8::1]' }), 1)).toBe('2001:db8::1');
    expect(clientIp(h({ 'x-forwarded-for': '203.0.113.7:99999999' }), 1)).toBeNull();
    expect(clientIp(h({ 'x-forwarded-for': '2001:db8::1:5123' }), 1)).toBe('2001:db8::1:5123');
  });
});
