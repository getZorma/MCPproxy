import { Alert, Chip } from '@heroui/react';
import { ChangePasswordForm } from '@/components/account/change-password-form';
import { RecoveryCodesSection } from '@/components/account/recovery-codes-section';
import { SessionsList } from '@/components/account/sessions-list';
import { PageHeader } from '@/components/ui/page-header';
import { Section } from '@/components/ui/section';
import { getOwnTotpStatus, listOwnSessions } from '@/lib/server/account';
import { getSessionToken, requireUser } from '@/lib/server/session';
import { formatUtc } from '@/lib/ui/account-format';
import { firstParam, type SearchParams } from '@/lib/ui/search-params';

export const metadata = { title: 'Security' };

export default async function SecurityPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requireUser();
  const [token, params] = [await getSessionToken(), await searchParams];
  const [totp, sessions] = await Promise.all([
    getOwnTotpStatus(actor),
    listOwnSessions(actor, token ?? ''),
  ]);

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader
        title="Security"
        description="Your authenticator app, recovery codes, password and active sessions."
      />

      {firstParam(params, 'notice') === 'recovery-used' ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>You signed in with a recovery code</Alert.Title>
            <Alert.Description>
              That code cannot be used again. Generate new ones when you are running low.
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}

      <Section
        title="Two-step verification"
        description="An authenticator app is required for every account."
        actions={
          totp.confirmedAt ? (
            <Chip color="success" variant="soft" size="sm">
              Enabled
            </Chip>
          ) : (
            <Chip color="danger" variant="soft" size="sm">
              Not set up
            </Chip>
          )
        }
      >
        <div className="space-y-4">
          <p className="text-sm text-muted">
            {totp.confirmedAt
              ? `Authenticator confirmed on ${formatUtc(totp.confirmedAt)}. To move to a new device, ask an administrator to reset it.`
              : 'No authenticator is set up. Sign out and in again to enrol.'}
          </p>
          <RecoveryCodesSection remaining={totp.unusedRecoveryCodes} />
        </div>
      </Section>

      <Section title="Password" description="Changing it signs out all your other sessions.">
        <ChangePasswordForm />
      </Section>

      <Section title="Active sessions" description="Where you are signed in right now.">
        <SessionsList
          sessions={sessions.map((s) => ({
            id: s.id,
            current: s.current,
            ip: s.ip,
            userAgent: s.userAgent,
            createdAt: s.createdAt.toISOString(),
            lastSeenAt: s.lastSeenAt.toISOString(),
          }))}
        />
      </Section>
    </div>
  );
}
