import { Waypoints } from 'lucide-react';
import Link from 'next/link';

export function Brand() {
  return (
    <Link
      href="/"
      className="flex items-center gap-2 rounded-lg px-1 py-1 text-sm font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-focus"
    >
      <span className="flex size-7 items-center justify-center rounded-lg bg-accent text-accent-foreground">
        <Waypoints className="size-4" aria-hidden />
      </span>
      MCP Gateway
    </Link>
  );
}
