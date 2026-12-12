'use client';

import { Alert, Button } from '@heroui/react';
import { CopyButton } from '../ui/copy-button';

export interface RecoveryCodesProps {
  codes: string[];
  /** Label of the confirmation button; the codes disappear from the page when it is pressed. */
  confirmLabel?: string;
  onConfirm: () => void;
  pending?: boolean;
}

/**
 * Shows freshly generated recovery codes exactly once. The caller drops the codes when
 * `onConfirm` fires; they are never put in a URL or storage.
 */
export function RecoveryCodes({
  codes,
  confirmLabel = 'I saved them',
  onConfirm,
  pending = false,
}: RecoveryCodesProps) {
  return (
    <div className="space-y-4">
      <Alert status="warning">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Title>Save these recovery codes now</Alert.Title>
          <Alert.Description>
            Each code works once if you lose access to your authenticator app. They are stored as
            hashes and cannot be shown again.
          </Alert.Description>
        </Alert.Content>
      </Alert>
      <ul
        aria-label="Recovery codes"
        className="grid grid-cols-1 gap-x-6 gap-y-1.5 rounded-lg border border-border bg-background-secondary p-3 font-mono text-sm sm:grid-cols-2"
      >
        {codes.map((code) => (
          <li key={code} className="select-all text-foreground">
            {code}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CopyButton value={codes.join('\n')} label="Copy all codes" showLabel variant="secondary" />
        <Button onPress={onConfirm} isPending={pending}>
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}
