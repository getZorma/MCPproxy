'use client';

import { useSyncExternalStore, type ReactNode } from 'react';

const subscribe = () => () => {};

/**
 * Renders its children in the browser only. HeroUI form controls that hide a native input (radio,
 * checkbox, switch) rely on an inline `style` that the CSP strips from server-rendered HTML; when
 * the browser renders them, React applies the styles through the CSSOM, which the CSP allows.
 */
export function ClientOnly({
  children,
  fallback = null,
}: {
  children: ReactNode;
  fallback?: ReactNode;
}) {
  const isClient = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  return isClient ? children : fallback;
}
