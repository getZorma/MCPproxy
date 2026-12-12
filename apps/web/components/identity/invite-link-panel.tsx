'use client';

import { formatTimestamp } from '@/lib/ui/identity';
import { SecretReveal } from '../ui/secret-reveal';

export interface InviteLinkPanelProps {
  username: string;
  url: string;
  /** ISO timestamp. */
  expiresAt: string;
  onDismiss?: () => void;
}

/** A one-time invite link: the user sets their password through it. */
export function InviteLinkPanel({ username, url, expiresAt, onDismiss }: InviteLinkPanelProps) {
  return (
    <div className="space-y-3">
      <p className="text-sm">
        Send this link to <strong>{username}</strong> so they can choose a password. It is valid
        until {formatTimestamp(expiresAt)} (24 hours) and works once.
      </p>
      <SecretReveal secret={url} noun="invite link" {...(onDismiss ? { onDismiss } : {})} />
    </div>
  );
}
