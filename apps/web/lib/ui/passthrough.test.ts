import { describe, expect, it } from 'vitest';
import {
  fullAccessProblem,
  grantReachesPassthrough,
  passthroughGrantEffect,
} from './passthrough.ts';

describe('fullAccessProblem', () => {
  it('has no problem when access is allowed', () => {
    expect(fullAccessProblem({ allowed: true }, 'you')).toBeNull();
  });

  it('explains a grant that is too narrow', () => {
    expect(fullAccessProblem({ allowed: false, denyReason: 'no_grant' }, 'you')).toContain(
      'whole-server grant',
    );
    expect(fullAccessProblem({ allowed: false, denyReason: 'no_grant' }, 'user')).toContain(
      'None of the grants of this user',
    );
  });

  it('explains a risk cap and an unavailable server', () => {
    expect(fullAccessProblem({ allowed: false, denyReason: 'instance_max_risk' }, 'you')).toContain(
      'below “destructive”',
    );
    expect(
      fullAccessProblem({ allowed: false, denyReason: 'instance_unavailable' }, 'you'),
    ).toContain('switched off');
    expect(fullAccessProblem({ allowed: false }, 'you')).toContain('cannot be used');
  });
});

describe('what a grant is worth on a passed-through server', () => {
  it('only a whole-server grant or the destructive level reaches it', () => {
    expect(grantReachesPassthrough({ kind: 'instance' })).toBe(true);
    expect(grantReachesPassthrough({ kind: 'risk', maxRisk: 'destructive' })).toBe(true);
    expect(grantReachesPassthrough({ kind: 'risk', maxRisk: 'write' })).toBe(false);
    expect(grantReachesPassthrough({ kind: 'risk', maxRisk: 'read' })).toBe(false);
    expect(grantReachesPassthrough({ kind: 'tool', toolName: 'x' })).toBe(false);
  });

  it('labels each kind and says why a grant is ineffective', () => {
    expect(passthroughGrantEffect({ kind: 'instance' })).toMatchObject({ effective: true });
    expect(passthroughGrantEffect({ kind: 'risk', maxRisk: 'destructive' })).toMatchObject({
      effective: true,
    });
    expect(passthroughGrantEffect({ kind: 'risk', maxRisk: 'read' })).toMatchObject({
      effective: false,
      text: 'No effect',
    });
    expect(passthroughGrantEffect({ kind: 'tool', toolName: 'x' }).reason).toContain('named-tool');
  });
});
