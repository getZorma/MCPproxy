'use client';

import { Button } from '@heroui/react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useTheme } from 'next-themes';
import { useSyncExternalStore } from 'react';

const noopSubscribe = () => () => {};

type ThemeName = 'light' | 'dark' | 'system';

const NEXT: Record<ThemeName, ThemeName> = { light: 'dark', dark: 'system', system: 'light' };
const LABEL: Record<ThemeName, string> = { light: 'Light', dark: 'Dark', system: 'System' };

export interface ThemeToggleProps {
  /** `icon` renders a compact icon button for the top bar. */
  variant?: 'text' | 'icon';
}

/** Cycles light → dark → system. Renders a neutral state until hydrated. */
export function ThemeToggle({ variant = 'text' }: ThemeToggleProps) {
  const { theme, setTheme } = useTheme();
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
  const current: ThemeName = hydrated && (theme === 'light' || theme === 'dark') ? theme : 'system';
  const next = NEXT[current];

  if (variant === 'icon') {
    const Icon = current === 'light' ? Sun : current === 'dark' ? Moon : Monitor;
    return (
      <Button
        isIconOnly
        size="sm"
        variant="ghost"
        aria-label={`Theme: ${LABEL[current]}. Switch to ${LABEL[next]}.`}
        onPress={() => setTheme(next)}
      >
        <Icon className="size-4" aria-hidden />
      </Button>
    );
  }

  return (
    <Button variant="secondary" size="sm" onPress={() => setTheme(next)}>
      Theme: {current}
    </Button>
  );
}
