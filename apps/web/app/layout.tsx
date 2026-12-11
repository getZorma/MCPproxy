import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';
import { getNonce } from '@/lib/security/nonce';
import { Providers } from './providers';

export const metadata: Metadata = {
  title: 'zorma MCP tools',
  description: 'Self-hosted MCP gateway',
  robots: { index: false, follow: false },
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Reading the nonce also opts every page into dynamic rendering, which the CSP requires.
  const nonce = await getNonce();
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* React Aria (HeroUI) reads this to nonce the <style> element it injects at runtime. */}
        {nonce ? <meta name="csp-nonce" content={nonce} /> : null}
      </head>
      <body className="min-h-dvh bg-background text-foreground antialiased">
        <Providers nonce={nonce}>{children}</Providers>
      </body>
    </html>
  );
}
