import { redirect } from 'next/navigation';
import { requireUser } from '@/lib/server/session';

/** The dashboard has no landing page of its own: everyone goes to their main list. */
export default async function HomePage() {
  const { user } = await requireUser();
  redirect(user.role === 'admin' ? '/servers' : '/me/servers');
}
