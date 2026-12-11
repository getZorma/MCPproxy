import { headers } from 'next/headers';

/**
 * The CSP nonce of the current request (set by `proxy.ts`). Pass it to anything that renders an
 * inline `<script>` or `<style>`. Reading request headers also makes the calling route render
 * dynamically, which nonces require: a statically prerendered page cannot carry one.
 */
export async function getNonce(): Promise<string | undefined> {
  return (await headers()).get('x-nonce') ?? undefined;
}
