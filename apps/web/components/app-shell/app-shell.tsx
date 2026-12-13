'use client';

import { Button, Drawer, useOverlayState } from '@heroui/react';
import { Menu } from 'lucide-react';
import type { ReactNode } from 'react';
import type { CurrentUser } from '@/lib/ui/current-user';
import { navFor } from '@/lib/ui/nav';
import { ThemeToggle } from '../theme-toggle';
import { Brand } from './brand';
import { SidebarNav } from './sidebar-nav';
import { UserMenu } from './user-menu';

export interface AppShellProps {
  user: CurrentUser;
  signOutAction?: () => Promise<void>;
  /** A newer version of the gateway is available (admins see a dot on Settings). */
  updateAvailable?: boolean;
  children: ReactNode;
}

/**
 * Dashboard frame: fixed sidebar on wide screens, a drawer on narrow ones, a top bar with the user
 * menu and theme toggle. Navigation is derived from the user's role; hiding the admin section is a
 * convenience, every admin page and action still checks the role on the server.
 */
export function AppShell({ user, signOutAction, updateAvailable, children }: AppShellProps) {
  const sections = navFor(user.role, { updateAvailable });
  const drawer = useOverlayState();

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
      <a
        href="#main"
        className="sr-only z-50 rounded-lg bg-accent px-3 py-2 text-accent-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        Skip to content
      </a>

      <aside className="hidden border-r border-separator bg-surface lg:block">
        <div className="sticky top-0 flex h-dvh flex-col gap-6 overflow-y-auto p-3">
          <div className="px-1 pt-1">
            <Brand />
          </div>
          <SidebarNav sections={sections} />
        </div>
      </aside>

      <Drawer.Backdrop isOpen={drawer.isOpen} onOpenChange={drawer.setOpen}>
        <Drawer.Content placement="left">
          <Drawer.Dialog aria-label="Navigation" className="max-w-72">
            <Drawer.CloseTrigger />
            <Drawer.Header>
              <Brand />
            </Drawer.Header>
            <Drawer.Body>
              <SidebarNav sections={sections} onNavigate={drawer.close} />
            </Drawer.Body>
          </Drawer.Dialog>
        </Drawer.Content>
      </Drawer.Backdrop>

      <div className="flex min-w-0 flex-col">
        <header className="sticky top-0 z-20 flex h-12 items-center gap-2 border-b border-separator bg-background/90 px-3 backdrop-blur sm:px-5">
          <Button
            isIconOnly
            size="sm"
            variant="ghost"
            className="lg:hidden"
            aria-label="Open navigation"
            onPress={drawer.open}
          >
            <Menu className="size-4" aria-hidden />
          </Button>
          <div className="lg:hidden">
            <Brand />
          </div>
          <div className="ml-auto flex items-center gap-1">
            <ThemeToggle variant="icon" />
            <UserMenu user={user} signOutAction={signOutAction} />
          </div>
        </header>
        <main
          id="main"
          tabIndex={-1}
          className="mx-auto w-full max-w-6xl flex-1 p-4 outline-none sm:p-6"
        >
          {children}
        </main>
      </div>
    </div>
  );
}
