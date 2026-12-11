/** Next.js `searchParams` after awaiting the Promise. */
export type SearchParams = Record<string, string | string[] | undefined>;

/** First value of a search parameter, or `undefined` when absent or empty. */
export function firstParam(params: SearchParams, name: string): string | undefined {
  const value = params[name];
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first === '' ? undefined : first;
}

/**
 * Builds `pathname?query` from the current parameters with `updates` applied. A `null` or empty
 * update removes the parameter. Changing any filter must drop `cursor`, so pass `cursor: null`.
 */
export function hrefWithParams(
  pathname: string,
  current: SearchParams,
  updates: Record<string, string | null | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(current)) {
    if (name in updates || value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) query.append(name, item);
  }
  for (const [name, value] of Object.entries(updates)) {
    if (value !== null && value !== undefined && value !== '') query.set(name, value);
  }
  const text = query.toString();
  return text ? `${pathname}?${text}` : pathname;
}
