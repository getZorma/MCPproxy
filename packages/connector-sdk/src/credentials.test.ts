import { describe, expect, it } from 'vitest';
import type * as Credentials from './credentials.ts';
import {
  isUpstreamAuthorizationRequired,
  UpstreamAuthorizationRequiredError,
} from './credentials.ts';

describe('isUpstreamAuthorizationRequired', () => {
  it('recognises the error and carries its state', () => {
    const error: unknown = new UpstreamAuthorizationRequiredError('reauthorization_required');
    expect(isUpstreamAuthorizationRequired(error)).toBe(true);
    expect(isUpstreamAuthorizationRequired(error) && error.state).toBe('reauthorization_required');
  });

  it('recognises an error created by another copy of this module', async () => {
    // The app bundle can hold this module twice: the class objects differ, the marker does not.
    const specifier = './credentials.ts?copy';
    const copy = (await import(/* @vite-ignore */ specifier)) as typeof Credentials;
    expect(copy.UpstreamAuthorizationRequiredError).not.toBe(UpstreamAuthorizationRequiredError);
    const foreign = new copy.UpstreamAuthorizationRequiredError('not_authorized');
    expect(foreign instanceof UpstreamAuthorizationRequiredError).toBe(false);
    expect(isUpstreamAuthorizationRequired(foreign)).toBe(true);
  });

  it('refuses everything else', () => {
    expect(
      isUpstreamAuthorizationRequired(new Error('The server has not been authorized yet')),
    ).toBe(false);
    expect(isUpstreamAuthorizationRequired({ state: 'not_authorized' })).toBe(false);
    expect(isUpstreamAuthorizationRequired(null)).toBe(false);
  });
});
