/** Same limits as the instance service (`validateSlug` in `@zorma/core`). */
export const SLUG_MIN = 3;
export const SLUG_MAX = 48;
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Slugs that would collide with a fixed route below `/servers`. */
export const RESERVED_SLUGS: readonly string[] = ['new'];

/** Suggests a slug from a display name: lower-case words joined by single hyphens. */
export function slugFromName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
}

/** An error message for an unusable slug, or `null` when it is fine. */
export function slugProblem(slug: string): string | null {
  if (slug.length < SLUG_MIN || slug.length > SLUG_MAX) {
    return `Use ${SLUG_MIN} to ${SLUG_MAX} characters.`;
  }
  if (!SLUG_PATTERN.test(slug)) {
    return 'Use lower-case letters, digits and single hyphens between them.';
  }
  if (RESERVED_SLUGS.includes(slug)) return `"${slug}" is reserved. Choose another slug.`;
  return null;
}
