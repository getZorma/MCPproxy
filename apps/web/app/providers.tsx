'use client';

import { ThemeProvider } from 'next-themes';
import type { ReactNode } from 'react';

/** HeroUI v3 needs no provider; next-themes sets both `class` and `data-theme` on <html>. */
export function Providers({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider attribute={['class', 'data-theme']} defaultTheme="system" enableSystem>
      {children}
    </ThemeProvider>
  );
}
