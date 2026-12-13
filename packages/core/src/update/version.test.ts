import { describe, expect, it } from 'vitest';
import { compareVersions, parseVersion, releaseApiUrl } from './version.ts';

describe('parseVersion', () => {
  it('reads plain, prefixed and pre-release versions', () => {
    expect(parseVersion('1.2.3')).toEqual([1, 2, 3]);
    expect(parseVersion('v10.0.7')).toEqual([10, 0, 7]);
    expect(parseVersion('1.2.3-rc.1')).toEqual([1, 2, 3]);
  });

  it('rejects anything that is not a version', () => {
    expect(parseVersion('dev')).toBeNull();
    expect(parseVersion('1.2')).toBeNull();
    expect(parseVersion('')).toBeNull();
  });
});

describe('compareVersions', () => {
  it('orders versions numerically, not as text', () => {
    expect(compareVersions('1.9.0', '1.10.0')).toBeLessThan(0);
    expect(compareVersions('2.0.0', '1.99.99')).toBeGreaterThan(0);
    expect(compareVersions('v1.2.3', '1.2.3')).toBe(0);
  });

  it('is null when a version is unknown', () => {
    expect(compareVersions('dev', '1.0.0')).toBeNull();
    expect(compareVersions('1.0.0', 'latest')).toBeNull();
  });
});

describe('releaseApiUrl', () => {
  it('maps the installer release address to the GitHub API', () => {
    const api = 'https://api.github.com/repos/getZorma/MCPproxy/releases/latest';
    expect(releaseApiUrl('https://github.com/getZorma/MCPproxy/releases/latest/download')).toBe(
      api,
    );
    expect(releaseApiUrl('https://github.com/getZorma/MCPproxy/releases/latest/')).toBe(api);
  });

  it('refuses other hosts and shapes', () => {
    expect(releaseApiUrl('https://example.com/o/r/releases/latest/download')).toBeNull();
    expect(releaseApiUrl('http://github.com/o/r/releases/latest/download')).toBeNull();
    expect(releaseApiUrl('https://github.com/o/r/releases/tag/v1.0.0')).toBeNull();
    expect(releaseApiUrl('https://github.com/o/r/releases/latest/download/../../x')).toBeNull();
  });
});
