/** "v1.2.3", "1.2.3", "1.2.3-rc.1" → [1, 2, 3]; anything else (for example "dev") → null. */
export function parseVersion(version: string): number[] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Negative when `a` is older than `b`; null when one of the versions is unknown. */
export function compareVersions(a: string, b: string): number | null {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
  return 0;
}

/**
 * `https://github.com/o/r/releases/latest/download` → `https://api.github.com/repos/o/r/releases/latest`.
 * Only GitHub release addresses are supported; anything else gives null.
 */
export function releaseApiUrl(releaseUrl: string): string | null {
  const match =
    /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\/latest(?:\/download)?\/?$/.exec(
      releaseUrl.trim(),
    );
  return match ? `https://api.github.com/repos/${match[1]}/${match[2]}/releases/latest` : null;
}
