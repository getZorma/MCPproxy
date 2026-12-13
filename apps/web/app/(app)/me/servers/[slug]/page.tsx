import { redirect } from 'next/navigation';
import { loadOwnServer } from '../loaders';

export default async function OwnServerIndex({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // 404 for anything that is not the user's own server, before revealing a redirect target.
  const server = await loadOwnServer(slug);
  redirect(`/me/servers/${server.slug}/overview`);
}
