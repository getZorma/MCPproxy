import { describe, expect, it } from 'vitest';
import {
  formatIp,
  ipInCidrs,
  isPublicIp,
  normalizeIp,
  parseCidr,
  parseIp,
  rateLimitKey,
} from './ip.ts';

describe('normalizeIp', () => {
  it.each([
    ['1.2.3.4', '1.2.3.4'],
    ['0.0.0.0', '0.0.0.0'],
    ['2001:DB8:0:0:0:0:0:1', '2001:db8::1'],
    ['2001:0db8:0000:0000:0001:0000:0000:0001', '2001:db8::1:0:0:1'],
    ['::', '::'],
    ['::1', '::1'],
    ['1:0:0:2:0:0:0:3', '1:0:0:2::3'],
    ['1:0:2:0:3:0:4:5', '1:0:2:0:3:0:4:5'],
    ['::ffff:1.2.3.4', '1.2.3.4'],
    ['::FFFF:0102:0304', '1.2.3.4'],
    ['64:ff9b::1.2.3.4', '64:ff9b::102:304'],
    ['fe80::1', 'fe80::1'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeIp(input)).toBe(expected);
  });

  it.each([
    '',
    'localhost',
    '1.2.3',
    '1.2.3.4.5',
    '256.1.1.1',
    '01.2.3.4',
    '0x7f.0.0.1',
    '1.2.3.-4',
    '1.2.3.4 ; drop',
    '1.2.3.4/8',
    '::1::',
    ':::',
    '1:2:3:4:5:6:7:8:9',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7::8',
    'fe80::1%eth0',
    'g::1',
    '12345::1',
    '::1.2.3',
    '1.2.3.4::1',
    '[::1]',
  ])('rejects %j', (input) => {
    expect(normalizeIp(input)).toBeNull();
  });
});

describe('parseCidr', () => {
  it('accepts ranges and single hosts', () => {
    expect(parseCidr('10.0.0.0/8')).toMatchObject({ family: 4, prefix: 8 });
    expect(parseCidr('10.1.2.3')).toMatchObject({ family: 4, prefix: 32 });
    expect(parseCidr('2001:db8::/32')).toMatchObject({ family: 6, prefix: 32 });
    expect(parseCidr('::1')).toMatchObject({ family: 6, prefix: 128 });
    expect(parseCidr('::ffff:10.0.0.0/104')).toMatchObject({ family: 4, prefix: 8 });
  });

  it.each([
    '10.0.0.0/33',
    '10.0.0.0/',
    '10.0.0.0/-1',
    '10.0.0.0/08',
    '::/129',
    'x/8',
    '/8',
    '1.2.3.4/8/9',
  ])('rejects %j', (input) => {
    expect(parseCidr(input)).toBeNull();
  });
});

describe('ipInCidrs', () => {
  it('matches IPv4 ranges on and off byte boundaries', () => {
    expect(ipInCidrs('10.1.2.3', ['10.0.0.0/8'])).toBe(true);
    expect(ipInCidrs('11.0.0.1', ['10.0.0.0/8'])).toBe(false);
    expect(ipInCidrs('192.168.1.130', ['192.168.1.128/25'])).toBe(true);
    expect(ipInCidrs('192.168.1.127', ['192.168.1.128/25'])).toBe(false);
    expect(ipInCidrs('1.2.3.4', ['0.0.0.0/0'])).toBe(true);
    expect(ipInCidrs('1.2.3.4', ['1.2.3.4/32'])).toBe(true);
    expect(ipInCidrs('1.2.3.5', ['1.2.3.4'])).toBe(false);
  });

  it('ignores host bits of the range', () => {
    expect(ipInCidrs('10.0.0.9', ['10.0.0.200/24'])).toBe(true);
  });

  it('matches IPv6 ranges', () => {
    expect(ipInCidrs('2001:db8::1', ['2001:db8::/32'])).toBe(true);
    expect(ipInCidrs('2001:db9::1', ['2001:db8::/32'])).toBe(false);
    expect(ipInCidrs('2001:db8:0:1::5', ['2001:db8:0:1::/64'])).toBe(true);
    expect(ipInCidrs('2001:db8:0:2::5', ['2001:db8:0:1::/64'])).toBe(false);
    expect(ipInCidrs('fe80::1', ['::/0'])).toBe(true);
    expect(ipInCidrs('::1', ['::1'])).toBe(true);
  });

  it('never matches across families, except for IPv4-mapped addresses', () => {
    expect(ipInCidrs('10.0.0.1', ['::/0'])).toBe(false);
    expect(ipInCidrs('::1', ['0.0.0.0/0'])).toBe(false);
    expect(ipInCidrs('::ffff:10.0.0.1', ['10.0.0.0/8'])).toBe(true);
    expect(ipInCidrs('::ffff:11.0.0.1', ['10.0.0.0/8'])).toBe(false);
    expect(ipInCidrs('10.0.0.1', ['::ffff:10.0.0.0/104'])).toBe(true);
  });

  it('fails closed on junk', () => {
    expect(ipInCidrs(null, ['0.0.0.0/0'])).toBe(false);
    expect(ipInCidrs(undefined, ['0.0.0.0/0'])).toBe(false);
    expect(ipInCidrs('', ['0.0.0.0/0'])).toBe(false);
    expect(ipInCidrs('not-an-ip', ['0.0.0.0/0', '::/0'])).toBe(false);
    expect(ipInCidrs('1.2.3.4', ['garbage', '10.0.0.0/8'])).toBe(false);
    expect(ipInCidrs('1.2.3.4', [])).toBe(false);
  });
});

describe('rateLimitKey', () => {
  it('uses IPv4 addresses as they are', () => {
    expect(rateLimitKey('203.0.113.7')).toBe('203.0.113.7');
    expect(rateLimitKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });

  it('groups IPv6 by /64', () => {
    const a = rateLimitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    const b = rateLimitKey('2001:db8:1:2:1::1');
    expect(a).toBe('2001:db8:1:2::/64');
    expect(b).toBe(a);
    expect(rateLimitKey('2001:db8:1:3::1')).not.toBe(a);
    expect(rateLimitKey('2001:0DB8:0001:0002::')).toBe(a);
  });

  it('maps missing or invalid input to one shared bucket', () => {
    expect(rateLimitKey(null)).toBe('unknown');
    expect(rateLimitKey('')).toBe('unknown');
    expect(rateLimitKey('nope')).toBe('unknown');
  });
});

describe('formatIp', () => {
  it('round-trips', () => {
    for (const text of ['::', '::1', '1::', '1:2:3:4:5:6:7:8', '2001:db8::', '0:0:1::']) {
      const ip = parseIp(text)!;
      expect(parseIp(formatIp(ip))).toEqual(ip);
    }
  });
});

describe('isPublicIp', () => {
  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '93.184.216.34',
    '100.63.255.255',
    '100.128.0.0',
    '172.15.255.255',
    '172.32.0.0',
    '169.253.255.255',
    '223.255.255.255',
    '2606:4700::1111',
    '2a00:1450:4001:81b::200e',
    '::ffff:8.8.8.8',
  ])('accepts %s', (ip) => {
    expect(isPublicIp(ip)).toBe(true);
  });

  it.each([
    // loopback, unspecified
    '127.0.0.1',
    '127.255.255.254',
    '0.0.0.0',
    '0.1.2.3',
    '::1',
    '::',
    // RFC 1918
    '10.0.0.1',
    '10.255.255.255',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    // link-local and the cloud metadata address
    '169.254.0.1',
    '169.254.169.254',
    'fe80::1',
    'febf::1',
    // CGNAT
    '100.64.0.1',
    '100.127.255.255',
    // unique-local, site-local
    'fc00::1',
    'fdff:ffff::1',
    'fec0::1',
    // multicast, broadcast, reserved
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    'ff02::1',
    // documentation, benchmarking, protocol assignments
    '192.0.2.1',
    '198.51.100.1',
    '203.0.113.1',
    '198.18.0.1',
    '192.0.0.1',
    '2001:db8::1',
    // IPv4 hidden inside IPv6
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    '::127.0.0.1',
    '64:ff9b::a00:1',
    '2002:a00:1::1',
    '2001::1',
  ])('refuses %s', (ip) => {
    expect(isPublicIp(ip)).toBe(false);
  });

  it('fails closed for anything that is not a bare address', () => {
    for (const value of [null, undefined, '', 'localhost', 'example.com', '[::1]', 'fe80::1%eth0'])
      expect(isPublicIp(value)).toBe(false);
    for (const value of ['1.1.1.1:443', '0x7f.0.0.1', '2130706433', '017700000001', '1.1.1'])
      expect(isPublicIp(value)).toBe(false);
  });
});
