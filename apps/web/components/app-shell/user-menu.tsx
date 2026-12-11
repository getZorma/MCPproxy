'use client';

import { Dropdown, Label } from '@heroui/react';
import { ChevronDown, LogOut, ShieldCheck, UserRound } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useRef } from 'react';
import type { CurrentUser } from '@/lib/ui/current-user';

export interface UserMenuProps {
  user: CurrentUser;
  /**
   * Server Action that ends the session. When omitted the sign-out item is shown disabled, so a
   * missing integration is visible instead of silently doing nothing.
   */
  signOutAction?: () => Promise<void>;
}

export function UserMenu({ user, signOutAction }: UserMenuProps) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);

  return (
    <>
      <Dropdown>
        <Dropdown.Trigger
          aria-label={`Account menu for ${user.username}`}
          className="flex items-center gap-2 rounded-lg px-2 py-1 text-sm outline-none hover:bg-default focus-visible:ring-2 focus-visible:ring-focus"
        >
          <span
            aria-hidden
            className="flex size-6 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent-soft-foreground uppercase"
          >
            {user.username.charAt(0)}
          </span>
          <span className="hidden max-w-32 truncate sm:inline">{user.username}</span>
          <ChevronDown className="size-3.5 text-muted" aria-hidden />
        </Dropdown.Trigger>
        <Dropdown.Popover placement="bottom end">
          <Dropdown.Menu
            aria-label="Account"
            disabledKeys={signOutAction ? [] : ['sign-out']}
            onAction={(key) => {
              if (key === 'profile') router.push('/me/profile');
              else if (key === 'security') router.push('/me/security');
              else if (key === 'sign-out') formRef.current?.requestSubmit();
            }}
          >
            <Dropdown.Section>
              <Dropdown.Item id="account" textValue="Account" isDisabled>
                <div className="flex flex-col">
                  <span className="text-sm font-medium text-foreground">{user.username}</span>
                  <span className="text-xs text-muted capitalize">{user.role}</span>
                </div>
              </Dropdown.Item>
            </Dropdown.Section>
            <Dropdown.Item id="profile" textValue="Profile">
              <UserRound className="size-4 text-muted" aria-hidden />
              <Label>Profile</Label>
            </Dropdown.Item>
            <Dropdown.Item id="security" textValue="Security">
              <ShieldCheck className="size-4 text-muted" aria-hidden />
              <Label>Security</Label>
            </Dropdown.Item>
            <Dropdown.Item id="sign-out" textValue="Sign out" variant="danger">
              <LogOut className="size-4" aria-hidden />
              <Label>Sign out</Label>
            </Dropdown.Item>
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
      {signOutAction ? <form ref={formRef} action={signOutAction} hidden /> : null}
    </>
  );
}
