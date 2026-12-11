import { Card } from '@heroui/react';
import { ThemeToggle } from '@/components/theme-toggle';
import { requireUser } from '@/lib/server/session';

export default async function HomePage() {
  // Every page checks for itself: layouts and pages render in parallel.
  await requireUser();
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-6 p-8">
      <header className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">zorma MCP tools</h1>
        <ThemeToggle />
      </header>
      <Card>
        <Card.Header>
          <Card.Title>Dashboard</Card.Title>
          <Card.Description>
            Instances, users, groups, grants and tokens will be managed here.
          </Card.Description>
        </Card.Header>
        <Card.Content>
          <p className="text-sm">
            MCP endpoints are served at <code>/mcp/&lt;slug&gt;</code>.
          </p>
        </Card.Content>
      </Card>
    </main>
  );
}
