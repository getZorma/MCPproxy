import {
  Activity,
  FileClock,
  KeyRound,
  Plug,
  Server,
  Settings,
  ShieldCheck,
  UserRound,
  Users,
  UsersRound,
  type LucideIcon,
} from 'lucide-react';
import type { NavIcon } from '@/lib/ui/nav';

const ICONS: Record<NavIcon, LucideIcon> = {
  servers: Server,
  users: Users,
  groups: UsersRound,
  audit: FileClock,
  settings: Settings,
  'my-servers': Server,
  tokens: KeyRound,
  connect: Plug,
  security: ShieldCheck,
  profile: UserRound,
  activity: Activity,
};

export function NavIconView({ name, className }: { name: NavIcon; className?: string }) {
  const Icon = ICONS[name];
  return <Icon className={className} aria-hidden />;
}
