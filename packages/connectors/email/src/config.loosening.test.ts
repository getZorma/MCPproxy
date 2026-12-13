import { describe, expect, it } from 'vitest';
import { ALLOW_LIST_LOOSENING, allowListLoosening } from './config.ts';

const check = (before: unknown, after: string | undefined) =>
  allowListLoosening(
    before === undefined ? {} : { allowedRecipients: before },
    after === undefined ? {} : { allowedRecipients: after },
  );

describe('allowListLoosening', () => {
  it.each([
    ['removing the list', 'example.com', undefined],
    ['blanking the list', 'example.com', '  '],
    ['adding a domain', 'example.com', 'example.com, other.org'],
    ['adding an address', 'example.com', 'example.com a@other.org'],
    ['swapping an address for another', 'a@example.com', 'b@example.com'],
    ['widening an address to its domain', 'a@example.com', 'example.com'],
    ['a subdomain is not covered by its parent', 'example.com', 'mail.example.com'],
  ])('flags %s', (_name, before, after) => {
    expect(check(before, after)).toBe(ALLOW_LIST_LOOSENING);
  });

  it.each([
    ['no list before and none after', undefined, undefined],
    ['adding a list to an open server', undefined, 'example.com'],
    ['the same list', 'example.com, a@other.org', 'example.com, a@other.org'],
    [
      'a reordered, re-cased and re-separated list',
      'Example.com a@other.org',
      'a@OTHER.org; example.com',
    ],
    ['dropping an entry', 'example.com, other.org', 'example.com'],
    ['narrowing a domain to an address', 'example.com', 'a@example.com'],
    ['a leading @ on a domain', 'example.com', '@example.com'],
    ['an invalid new list, which refuses every send', 'example.com', 'not a domain!'],
  ])('allows %s', (_name, before, after) => {
    expect(check(before, after)).toBeUndefined();
  });

  it('treats an invalid stored list as nothing allowed', () => {
    expect(check('not a domain!', 'example.com')).toBe(ALLOW_LIST_LOOSENING);
    expect(check('not a domain!', undefined)).toBe(ALLOW_LIST_LOOSENING);
    expect(check('not a domain!', 'not a domain!')).toBeUndefined();
  });

  it('cannot be bypassed by breaking the list first and replacing it second', () => {
    expect(check('example.com', 'not a domain!')).toBeUndefined();
    expect(check('not a domain!', 'other.org')).toBe(ALLOW_LIST_LOOSENING);
  });

  it('is wired into the connector', async () => {
    const { emailConnector } = await import('./index.ts');
    expect(emailConnector.configLoosening).toBe(allowListLoosening);
  });
});
