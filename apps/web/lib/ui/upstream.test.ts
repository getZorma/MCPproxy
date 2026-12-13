import { describe, expect, it } from 'vitest';
import { endpointChanged, endpointNoun, upstreamHost, upstreamSummary } from './upstream';

const MAIL = ['imapHost', 'imapPort', 'smtpHost', 'smtpPort'];

describe('upstreamSummary', () => {
  it('is the URL for baseUrl connectors, empty when absent', () => {
    expect(upstreamSummary({ baseUrl: 'https://pve.example.com:8006' }, ['baseUrl'])).toBe(
      'https://pve.example.com:8006',
    );
    expect(upstreamSummary({}, ['baseUrl'])).toBe('');
    expect(upstreamSummary({ baseUrl: 5 }, ['baseUrl'])).toBe('');
  });

  it('pairs each host with its port', () => {
    expect(
      upstreamSummary(
        {
          imapHost: 'imap.example.com',
          imapPort: 993,
          smtpHost: 'smtp.example.com',
          smtpPort: 465,
        },
        MAIL,
      ),
    ).toBe('imap.example.com:993, smtp.example.com:465');
  });

  it('skips pairs whose host is unset and tolerates a missing port', () => {
    expect(
      upstreamSummary({ imapHost: 'imap.example.com', imapPort: 993, smtpPort: 465 }, MAIL),
    ).toBe('imap.example.com:993');
    expect(upstreamSummary({ imapHost: ' ', smtpHost: 'smtp.example.com' }, MAIL)).toBe(
      'smtp.example.com',
    );
    expect(upstreamSummary({}, MAIL)).toBe('');
  });

  it('understands plain host and port keys', () => {
    expect(upstreamSummary({ host: 'h.example.com', port: 143 }, ['host', 'port'])).toBe(
      'h.example.com:143',
    );
  });
});

describe('upstreamHost', () => {
  it('is hostOf(baseUrl) for baseUrl connectors', () => {
    expect(upstreamHost({ baseUrl: 'https://pve.example.com:8006/x' }, ['baseUrl'])).toBe(
      'pve.example.com',
    );
    expect(upstreamHost({ baseUrl: 'nonsense' }, ['baseUrl'])).toBe('');
    expect(upstreamHost({}, ['baseUrl'])).toBe('');
  });

  it('is the first set host otherwise', () => {
    expect(upstreamHost({ imapHost: 'imap.example.com', smtpHost: 's.example.com' }, MAIL)).toBe(
      'imap.example.com',
    );
    expect(upstreamHost({ smtpHost: 's.example.com' }, MAIL)).toBe('s.example.com');
    expect(upstreamHost({}, MAIL)).toBe('');
  });
});

describe('endpointChanged', () => {
  it('compares only the endpoint keys, treating missing as undefined', () => {
    expect(endpointChanged({ a: 1, region: 'eu' }, { a: 1, region: 'us' }, ['a'])).toBe(false);
    expect(endpointChanged({ a: 1 }, { a: 2 }, ['a'])).toBe(true);
    expect(endpointChanged({}, { smtpHost: 'x' }, ['smtpHost'])).toBe(true);
    expect(endpointChanged({ smtpHost: undefined }, {}, ['smtpHost'])).toBe(false);
  });
});

describe('endpointNoun', () => {
  it('keeps "base URL" for baseUrl-only connectors', () => {
    expect(endpointNoun(['baseUrl'])).toBe('base URL');
    expect(endpointNoun(MAIL)).toBe('server address');
  });
});
