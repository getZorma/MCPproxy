'use client';

import { Alert, Button } from '@heroui/react';
import { Eye, EyeOff } from 'lucide-react';
import { useState } from 'react';
import { CopyButton } from './copy-button';

export interface SecretRevealProps {
  /** The plaintext secret, available to the browser only in the response that created it. */
  secret: string;
  /** What it is, for the warning and button labels: "token", "recovery code". */
  noun?: string;
  /** Called when the user confirms they stored it, so the page can drop the value. */
  onDismiss?: () => void;
}

/**
 * Shows a newly created secret exactly once. The value is masked until revealed, can be copied
 * without revealing it, and the component renders a warning that it cannot be shown again.
 * The caller must not persist the value anywhere (no URL, no local storage).
 */
export function SecretReveal({ secret, noun = 'token', onDismiss }: SecretRevealProps) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="space-y-3">
      <Alert status="warning">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Title>Copy your {noun} now</Alert.Title>
          <Alert.Description>
            This is the only time it is shown. It is stored as a hash and cannot be displayed again.
            If you lose it, create a new one.
          </Alert.Description>
        </Alert.Content>
      </Alert>
      <div className="flex items-center gap-2 rounded-lg border border-border bg-background-secondary p-2">
        <code
          className="min-w-0 flex-1 break-all px-1 font-mono text-sm text-foreground"
          aria-label={`Your new ${noun}`}
        >
          {visible ? secret : '•'.repeat(Math.min(secret.length, 40))}
        </code>
        <Button
          isIconOnly
          size="sm"
          variant="tertiary"
          aria-label={visible ? `Hide ${noun}` : `Show ${noun}`}
          onPress={() => setVisible((v) => !v)}
        >
          {visible ? (
            <EyeOff className="size-4" aria-hidden />
          ) : (
            <Eye className="size-4" aria-hidden />
          )}
        </Button>
        <CopyButton value={secret} label={`Copy ${noun}`} showLabel variant="secondary" />
      </div>
      {onDismiss ? (
        <div className="flex justify-end">
          <Button size="sm" variant="primary" onPress={onDismiss}>
            I have stored it
          </Button>
        </div>
      ) : null}
    </div>
  );
}
