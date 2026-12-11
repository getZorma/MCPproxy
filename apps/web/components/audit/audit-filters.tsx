import { buttonVariants, inputVariants } from '@heroui/styles';
import { Search } from 'lucide-react';
import Link from 'next/link';
import { RISKS, TOOL_CALL_OUTCOMES } from '@zorma/shared';
import { CUSTOM_RANGE, RANGE_PRESETS, type AuditFilterValues } from '@/lib/ui/audit-filters';
import { outcomeLabel } from '@/lib/ui/audit-text';
import { cn } from '../ui/cn';

export type AuditFilterField =
  'user' | 'server' | 'tool' | 'risk' | 'decision' | 'outcome' | 'action' | 'range';

/** Admin actions the services write today; the field still accepts any exact value. */
const KNOWN_ACTIONS = [
  'audit.export',
  'audit.purge',
  'grant.create',
  'grant.delete',
  'grant.self_granted',
  'group.create',
  'group.delete',
  'instance.create',
  'instance.delete',
  'instance.disable',
  'instance.rotate_secrets',
  'instance.set_max_risk',
  'instance.tools_disable',
  'instance.update',
  'settings.update',
  'setup.complete',
  'token.create',
  'token.revoke',
  'token.rotate',
  'user.create',
  'user.delete',
  'user.disable',
  'user.invite_accepted',
];

const field = cn(inputVariants({}), 'h-9 w-full py-0');

function Labelled({
  id,
  label,
  hint,
  className,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn('flex min-w-36 flex-col gap-1', className)}>
      <label htmlFor={id} className="text-xs font-medium text-muted">
        {label}
        {hint ? <span className="font-normal"> {hint}</span> : null}
      </label>
      {children}
    </div>
  );
}

/**
 * Filter form of the audit pages: a plain GET form (works without JavaScript), every value ends
 * up in the URL, and a new search always starts at the first page because `cursor` and `back`
 * are not fields. Times are UTC.
 */
export function AuditFilters({
  pathname,
  fields,
  values,
  hidden = {},
  servers = [],
  userLabel = 'User',
  clearHref,
  canClear,
}: {
  pathname: string;
  fields: AuditFilterField[];
  values: AuditFilterValues;
  /** Parameters to keep as they are, e.g. the tab. */
  hidden?: Record<string, string>;
  servers?: { slug: string; name: string }[];
  userLabel?: string;
  clearHref: string;
  canClear: boolean;
}) {
  const has = (name: AuditFilterField) => fields.includes(name);
  const custom = values.range === CUSTOM_RANGE;

  return (
    <form
      action={pathname}
      method="get"
      role="search"
      aria-label="Filters"
      className="flex flex-wrap items-end gap-3"
    >
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}

      {has('user') ? (
        <Labelled id="f-user" label={userLabel} hint="(exact name)">
          <input
            id="f-user"
            name="user"
            type="search"
            defaultValue={values.user}
            autoComplete="off"
            className={field}
          />
        </Labelled>
      ) : null}

      {has('server') ? (
        <Labelled id="f-server" label="Server">
          <select id="f-server" name="server" defaultValue={values.server} className={field}>
            <option value="">All servers</option>
            {values.server && !servers.some((s) => s.slug === values.server) ? (
              <option value={values.server}>{values.server} (unknown)</option>
            ) : null}
            {servers.map((s) => (
              <option key={s.slug} value={s.slug}>
                {s.name === s.slug ? s.slug : `${s.name} (${s.slug})`}
              </option>
            ))}
          </select>
        </Labelled>
      ) : null}

      {has('tool') ? (
        <Labelled id="f-tool" label="Tool" hint="(exact name)">
          <input
            id="f-tool"
            name="tool"
            type="search"
            defaultValue={values.tool}
            autoComplete="off"
            className={field}
          />
        </Labelled>
      ) : null}

      {has('action') ? (
        <Labelled id="f-action" label="Action" hint="(exact)">
          <input
            id="f-action"
            name="action"
            type="search"
            list="f-action-list"
            defaultValue={values.action}
            autoComplete="off"
            className={field}
          />
          <datalist id="f-action-list">
            {KNOWN_ACTIONS.map((action) => (
              <option key={action} value={action} />
            ))}
          </datalist>
        </Labelled>
      ) : null}

      {has('risk') ? (
        <Labelled id="f-risk" label="Risk">
          <select id="f-risk" name="risk" defaultValue={values.risk} className={field}>
            <option value="">Any risk</option>
            {RISKS.map((risk) => (
              <option key={risk} value={risk}>
                {risk.charAt(0).toUpperCase() + risk.slice(1)}
              </option>
            ))}
          </select>
        </Labelled>
      ) : null}

      {has('decision') ? (
        <Labelled id="f-decision" label="Decision">
          <select id="f-decision" name="decision" defaultValue={values.decision} className={field}>
            <option value="">Allowed and denied</option>
            <option value="allow">Allowed</option>
            <option value="deny">Denied</option>
          </select>
        </Labelled>
      ) : null}

      {has('outcome') ? (
        <Labelled id="f-outcome" label="Outcome">
          <select id="f-outcome" name="outcome" defaultValue={values.outcome} className={field}>
            <option value="">Any outcome</option>
            {TOOL_CALL_OUTCOMES.map((outcome) => (
              <option key={outcome} value={outcome}>
                {outcomeLabel(outcome)}
              </option>
            ))}
          </select>
        </Labelled>
      ) : null}

      {has('range') ? (
        <>
          <Labelled id="f-range" label="Time range">
            <select id="f-range" name="range" defaultValue={values.range} className={field}>
              <option value="">Any time</option>
              {RANGE_PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>
                  {preset.label}
                </option>
              ))}
              <option value={CUSTOM_RANGE}>Custom range (From / To)</option>
            </select>
          </Labelled>
          <Labelled id="f-from" label="From" hint="(UTC)" className="min-w-44">
            <input
              id="f-from"
              name="from"
              type="datetime-local"
              defaultValue={custom ? values.from : ''}
              className={field}
            />
          </Labelled>
          <Labelled id="f-to" label="To" hint="(UTC)" className="min-w-44">
            <input
              id="f-to"
              name="to"
              type="datetime-local"
              defaultValue={custom ? values.to : ''}
              className={field}
            />
          </Labelled>
        </>
      ) : null}

      <div className="flex items-center gap-2">
        <button type="submit" className={buttonVariants({ variant: 'secondary', size: 'md' })}>
          <Search className="size-4" aria-hidden />
          Apply
        </button>
        {canClear ? (
          <Link href={clearHref} className={buttonVariants({ variant: 'ghost', size: 'md' })}>
            Clear
          </Link>
        ) : null}
      </div>
    </form>
  );
}
