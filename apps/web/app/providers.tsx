'use client';

import { ThemeProvider } from 'next-themes';
import type { ReactNode } from 'react';
import { z } from 'zod';

// zod 4 compiles object parsers with `new Function` unless told not to. The page's CSP forbids
// eval, and browsers report even zod's guarded feature probe as a violation.
if (typeof window !== 'undefined') z.config({ jitless: true });

/** HeroUI v3 needs no provider; next-themes sets both `class` and `data-theme` on <html>. */
export function Providers({ children, nonce }: { children: ReactNode; nonce?: string }) {
  return (
    <ThemeProvider
      attribute={['class', 'data-theme']}
      defaultTheme="system"
      enableSystem
      nonce={nonce}
    >
      {children}
    </ThemeProvider>
  );
}
