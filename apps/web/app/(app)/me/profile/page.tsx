import { notFound } from 'next/navigation';
import { Chip } from '@heroui/react';
import { EmailForm } from '@/components/account/email-form';
import { PageHeader } from '@/components/ui/page-header';
import { DescriptionList, Section } from '@/components/ui/section';
import { getOwnProfile } from '@/lib/server/account';
import { requireUser } from '@/lib/server/session';
import { formatUtc } from '@/lib/ui/account-format';

export const metadata = { title: 'Profile' };

export default async function ProfilePage() {
  const { actor } = await requireUser();
  const profile = await getOwnProfile(actor);
  if (!profile) notFound();

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader title="Profile" description="Your account at a glance." />
      <Section title="Account">
        <DescriptionList
          items={[
            {
              term: 'Username',
              description: <span className="font-medium">{profile.username}</span>,
            },
            {
              term: 'Role',
              description: (
                <Chip
                  size="sm"
                  variant="soft"
                  color={profile.role === 'admin' ? 'accent' : 'default'}
                >
                  {profile.role === 'admin' ? 'Administrator' : 'User'}
                </Chip>
              ),
            },
            { term: 'Last sign-in', description: formatUtc(profile.lastLoginAt) },
            { term: 'Member since', description: formatUtc(profile.createdAt) },
          ]}
        />
        <p className="mt-4 text-sm text-muted">
          Your username and role are managed by an administrator.
        </p>
      </Section>
      <Section
        title="Contact"
        description="Optional. Used by administrators to reach you; never shown to other users."
      >
        <EmailForm initial={profile.email} />
      </Section>
    </div>
  );
}
