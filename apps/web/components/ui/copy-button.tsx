'use client';

import { Button } from '@heroui/react';
import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

export interface CopyButtonProps {
  /** Text placed on the clipboard. */
  value: string;
  /** Accessible name, e.g. "Copy token". Defaults to "Copy". */
  label?: string;
  /** Show the label next to the icon. */
  showLabel?: boolean;
  size?: 'sm' | 'md';
  variant?: 'secondary' | 'tertiary' | 'ghost' | 'outline';
  className?: string;
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Insecure contexts (plain http on a LAN host) have no async clipboard API.
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

/** Copies `value` and confirms with an announced "Copied" state. */
export function CopyButton({
  value,
  label = 'Copy',
  showLabel = false,
  size = 'sm',
  variant = 'tertiary',
  className,
}: CopyButtonProps) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    const ok = await writeClipboard(value);
    setState(ok ? 'copied' : 'failed');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 2000);
  }

  const text = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : label;
  return (
    <>
      <Button
        size={size}
        variant={variant}
        isIconOnly={!showLabel}
        aria-label={showLabel ? undefined : label}
        onPress={copy}
        className={className}
      >
        {state === 'copied' ? (
          <Check className="size-4" aria-hidden />
        ) : (
          <Copy className="size-4" aria-hidden />
        )}
        {showLabel ? text : null}
      </Button>
      <span role="status" aria-live="polite" className="sr-only">
        {state === 'idle' ? '' : text}
      </span>
    </>
  );
}
