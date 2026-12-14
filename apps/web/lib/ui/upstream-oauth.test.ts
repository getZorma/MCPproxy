import { describe, expect, it } from 'vitest';
import {
  accessTokenText,
  clientText,
  formatInstant,
  isFollowableUrl,
  markerMessage,
  parseOAuthMarker,
  presentStatus,
  scopeList,
  toUpstreamOAuthInfo,
  type UpstreamOAuthInfo,
} from './upstream-oauth.ts';

const NOW = new Date('2026-12-14T12:00:00Z');

const info = (patch: Partial<UpstreamOAuthInfo> = {}): UpstreamOAuthInfo => ({
  status: 'authorized',
  issuer: 'https://auth.example.com',
  scope: 'read write',
  clientId: 'abc',
  clientSource: 'registered',
  authorizedAt: '2026-12-14T09:30:00.000Z',
  authorizedBy: 'robin',
  accessExpiresAt: '2026-12-14T13:00:00.000Z',
  lastRefreshAt: null,
  lastError: null,
  hasRefreshToken: true,
  ...patch,
});

describe('status presentation', () => {
  it('labels the three states and says what is needed', () => {
    expect(presentStatus('authorized')).toMatchObject({
      label: 'Authorized',
      tone: 'success',
      actionLabel: 'Authorize again',
      needsAction: false,
      canDisconnect: true,
    });
    expect(presentStatus('not_authorized')).toMatchObject({
      label: 'Not authorized',
      tone: 'warning',
      actionLabel: 'Authorize',
      needsAction: true,
      canDisconnect: false,
    });
    expect(presentStatus('reauthorization_required')).toMatchObject({
      label: 'Authorization required again',
      tone: 'danger',
      actionLabel: 'Authorize again',
      needsAction: true,
      canDisconnect: true,
    });
  });
});

describe('toUpstreamOAuthInfo', () => {
  it('keeps what the card shows, as plain data', () => {
    const result = toUpstreamOAuthInfo({
      status: 'authorized',
      issuer: 'https://auth.example.com',
      scope: 'read',
      clientId: 'abc',
      clientSource: 'configured',
      authorizedAt: new Date('2026-12-14T09:30:00Z'),
      authorizedBy: { username: 'robin' },
      accessExpiresAt: null,
      lastRefreshAt: new Date('2026-12-14T10:00:00Z'),
      lastError: null,
      hasRefreshToken: false,
    });
    expect(result).toMatchObject({
      authorizedAt: '2026-12-14T09:30:00.000Z',
      authorizedBy: 'robin',
      accessExpiresAt: null,
      lastRefreshAt: '2026-12-14T10:00:00.000Z',
    });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
});

describe('facts', () => {
  it('names where the client comes from', () => {
    expect(clientText({ clientId: 'abc', clientSource: 'registered' })).toBe(
      'abc (registered by the gateway)',
    );
    expect(clientText({ clientId: 'abc', clientSource: 'configured' })).toBe(
      'abc (entered in the settings)',
    );
    expect(clientText({ clientId: null, clientSource: null })).toBe('Not registered yet');
  });

  it('formats instants in UTC and splits scopes', () => {
    expect(formatInstant('2026-12-14T09:30:00.000Z')).toBe('2026-12-14 09:30 UTC');
    expect(formatInstant(null)).toBeNull();
    expect(formatInstant('nonsense')).toBeNull();
    expect(scopeList('a  b')).toEqual(['a', 'b']);
    expect(scopeList(null)).toEqual([]);
  });

  it('says whether the access token renews itself', () => {
    expect(accessTokenText(info(), NOW)).toBe('Expires 2026-12-14 13:00 UTC, renews automatically');
    expect(accessTokenText(info({ hasRefreshToken: false }), NOW)).toContain('cannot renew');
    expect(accessTokenText(info({ accessExpiresAt: '2026-12-14T11:00:00.000Z' }), NOW)).toBe(
      'Expired 2026-12-14 11:00 UTC; the gateway renews it with the next request',
    );
    expect(
      accessTokenText(
        info({ accessExpiresAt: '2026-12-14T11:00:00.000Z', hasRefreshToken: false }),
        NOW,
      ),
    ).toContain('authorize again');
    expect(accessTokenText(info({ accessExpiresAt: null }), NOW)).toBe('Renews automatically');
    expect(accessTokenText(info({ status: 'not_authorized' }), NOW)).toBe('No access token stored');
  });
});

describe('?oauth= marker', () => {
  it('accepts the three outcomes only', () => {
    expect(parseOAuthMarker('authorized')).toBe('authorized');
    expect(parseOAuthMarker(['denied', 'x'])).toBe('denied');
    expect(parseOAuthMarker('failed')).toBe('failed');
    expect(parseOAuthMarker('<script>')).toBeNull();
    expect(parseOAuthMarker(undefined)).toBeNull();
  });

  it('has a message per outcome, and one for a list page', () => {
    expect(markerMessage('authorized').tone).toBe('success');
    expect(markerMessage('denied').tone).toBe('warning');
    expect(markerMessage('failed').tone).toBe('danger');
    expect(markerMessage('failed', 'list').description).toContain('Open the server');
  });
});

describe('isFollowableUrl', () => {
  it('only follows web addresses', () => {
    expect(isFollowableUrl('https://auth.example.com/authorize?x=1')).toBe(true);
    expect(isFollowableUrl('http://localhost:9000/authorize')).toBe(true);
    expect(isFollowableUrl('javascript:alert(1)')).toBe(false);
    expect(isFollowableUrl('data:text/html,hi')).toBe(false);
    expect(isFollowableUrl('/relative')).toBe(false);
  });
});
