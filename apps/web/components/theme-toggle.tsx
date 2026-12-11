'use client';

import { Button } from '@heroui/react';
import { useTheme } from 'next-themes';
import { useSyncExternalStore } from 'react';

const noopSubscribe = () => () => {};

/** Cycles light → dark → system. Renders a neutral label until hydrated. */
export function ThemeToggle() {
  const { theme, setTheme } = useTheme();
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
  const current = hydrated ? (theme ?? 'system') : 'system';
  const next = current === 'light' ? 'dark' : current === 'dark' ? 'system' : 'light';

  return (
    <Button variant="secondary" size="sm" onPress={() => setTheme(next)}>
      Theme: {current}
    </Button>
  );
}
