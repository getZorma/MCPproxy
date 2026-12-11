import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';

/** Everything under /dev is a development aid and does not exist in production builds. */
export default function DevLayout({ children }: { children: ReactNode }) {
  if (process.env.NODE_ENV === 'production') notFound();
  return children;
}
