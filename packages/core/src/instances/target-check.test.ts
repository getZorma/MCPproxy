import type { HostResolver } from '@zorma/connector-sdk';
import { newId, type UserId } from '@zorma/shared';
import { describe, expect, it } from 'vitest';
import { checkTarget, TARGET_NOT_ALLOWED_MESSAGE } from './internal.ts';

const DNS: Record<string, string[]> = {
  'imap.public.test': ['93.184.216.34'],
  'smtp.public.test': ['93.184.216.34'],
  'imap.internal.test': ['10.0.0.5'],
  'smtp.internal.test': ['192.168.1.20'],
};
const resolveHost: HostResolver = async (hostname) => {
  const addresses = DNS[hostname];
  if (!addresses) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return addresses.map((address) => ({ address, family: 4 }));
};

function deps(allowPrivateTargets = false) {
  return {
    resolveHost,
    userInstanceSettings: async () => ({ enabled: true, maxPerUser: 10, allowPrivateTargets }),
  };
}
const owned = { ownerUserId: newId<UserId>() };

describe('checkTarget for connectors with IMAP and SMTP hosts', () => {
  it('accepts public IMAP and SMTP hosts', async () => {
    const result = await checkTarget(deps(), owned, {
      imapHost: 'imap.public.test',
      smtpHost: 'smtp.public.test',
    });
    expect(result.ok).toBe(true);
  });

  it.each([
    ['imapHost', { imapHost: 'imap.internal.test' }],
    ['imapHost', { imapHost: '127.0.0.1' }],
    ['imapHost', { imapHost: 'unknown.test' }],
    ['smtpHost', { imapHost: 'imap.public.test', smtpHost: 'smtp.internal.test' }],
    ['smtpHost', { imapHost: 'imap.public.test', smtpHost: '169.254.169.254' }],
  ])('refuses a non-public %s', async (field, config) => {
    const result = await checkTarget(deps(), owned, config);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.fieldErrors).toEqual({
        [`config.${field}`]: [TARGET_NOT_ALLOWED_MESSAGE],
      });
    }
  });

  it('leaves an unset SMTP host alone', async () => {
    const result = await checkTarget(deps(), owned, { imapHost: 'imap.public.test' });
    expect(result.ok).toBe(true);
  });

  it('checks nothing while private targets are allowed, or for administrators', async () => {
    const config = { imapHost: 'imap.internal.test', smtpHost: '10.1.1.1' };
    expect((await checkTarget(deps(true), owned, config)).ok).toBe(true);
    expect((await checkTarget(deps(), { ownerUserId: null }, config)).ok).toBe(true);
  });
});
