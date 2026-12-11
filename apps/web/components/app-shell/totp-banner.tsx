'use client';

import { Alert, Link } from '@heroui/react';

/** Shown on every page until the user has enrolled two-factor authentication. */
export function TotpBanner() {
  return (
    <Alert status="warning" className="mb-5">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>Two-factor authentication is not set up</Alert.Title>
        <Alert.Description>
          Every account needs an authenticator app.{' '}
          <Link href="/me/security">Set it up in Security</Link>.
        </Alert.Description>
      </Alert.Content>
    </Alert>
  );
}
