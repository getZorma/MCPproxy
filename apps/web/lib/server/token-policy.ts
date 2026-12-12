import type { Risk } from '@zorma/shared';

/**
 * Whether creating a token with this risk cap needs a fresh re-authentication. A token that is
 * not capped below destructive can use destructive tools whenever its owner holds such a grant,
 * today or later, so minting one is a sensitive step. A cap at read or write is not.
 */
export function tokenNeedsReauth(maxRisk: Risk | null | undefined): boolean {
  return maxRisk === null || maxRisk === undefined || maxRisk === 'destructive';
}
