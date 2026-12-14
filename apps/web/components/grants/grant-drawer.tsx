'use client';

import {
  Alert,
  Button,
  Checkbox,
  ComboBox,
  Description,
  Drawer,
  Header,
  Input,
  Label,
  ListBox,
  Radio,
  RadioGroup,
  TextField,
} from '@heroui/react';
import { RISKS, type Risk } from '@zorma/shared';
import { User, UsersRound } from 'lucide-react';
import { useEffect, useMemo, useState, type Key } from 'react';
import type { ActionResult } from '@/lib/actions/action';
import {
  applyShortcut,
  filterTools,
  formatPassthroughPreview,
  formatPreview,
  groupToolsByRisk,
  isScopeEmpty,
  needsDestructiveConfirmation,
  RISK_LABEL,
  type GrantDraft,
  type GrantPreview,
  type GrantPreviewFn,
  type GrantScope,
  type GrantSubject,
  type GrantTool,
} from '@/lib/ui/grants';
import { RiskBadge } from '../ui/risk-badge';
import { cn } from '../ui/cn';

export interface GrantSubmit {
  subject: Pick<GrantSubject, 'kind' | 'id'>;
  scope: GrantScope;
  /** Last day of the grant, `YYYY-MM-DD` (UTC); `null` for no expiry. */
  expiresOn: string | null;
  /** What the user typed to confirm destructive tools; only set when that step was shown. */
  confirmSlug?: string;
}

export interface GrantDrawerProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  /** Slug of the server; the user types it to confirm when destructive tools are added. */
  serverSlug: string;
  serverName?: string;
  subjects: GrantSubject[];
  tools: GrantTool[];
  /**
   * A remote MCP server the gateway only proxies: it has no tools to list, so the only grant
   * that works is the whole server (and reaches every tool as destructive).
   */
  passthrough?: boolean;
  /** The grant being edited. Omit for a new grant. */
  initial?: GrantDraft;
  /** Subject preselected in a new grant (it stays changeable). */
  defaultSubject?: GrantSubject | null;
  /** The signed-in user; granting to this user shows the self-grant note. */
  selfUserId?: string;
  /** Counts what the draft would grant and how many users it reaches. */
  preview: GrantPreviewFn;
  onSubmit: (grant: GrantSubmit) => Promise<ActionResult<unknown>>;
}

/** Side panel to create or edit one grant on a server. */
export function GrantDrawer({ isOpen, onOpenChange, ...rest }: GrantDrawerProps) {
  return (
    <Drawer.Backdrop isOpen={isOpen} onOpenChange={onOpenChange}>
      <Drawer.Content placement="right">
        <Drawer.Dialog
          aria-label={rest.initial ? 'Edit grant' : 'Add grant'}
          className="w-full sm:max-w-xl"
        >
          <Drawer.CloseTrigger />
          <GrantForm {...rest} onClose={() => onOpenChange(false)} />
        </Drawer.Dialog>
      </Drawer.Content>
    </Drawer.Backdrop>
  );
}

type GrantFormProps = Omit<GrantDrawerProps, 'isOpen' | 'onOpenChange'> & { onClose: () => void };

/** The one grant that works on a passed-through server. */
const PASSTHROUGH_SCOPE_KINDS = [
  {
    id: 'full',
    label: 'Whole server',
    hint: 'Every tool of the remote server, unfiltered. The remote server decides what its tools do, so this counts as destructive access.',
  },
] as const;

const SCOPE_KINDS = [
  {
    id: 'full',
    label: 'Full server',
    hint: 'Every tool of this server, including tools added later.',
  },
  {
    id: 'risk',
    label: 'Up to risk level',
    hint: 'Every tool up to the chosen level. Includes tools added later.',
  },
  {
    id: 'tools',
    label: 'Custom tools',
    hint: 'A fixed list of tools, stored as one grant per tool. Tools added later are not included.',
  },
] as const;

function GrantForm({
  serverSlug,
  serverName,
  subjects,
  tools,
  passthrough = false,
  initial,
  defaultSubject,
  selfUserId,
  preview,
  onSubmit,
  onClose,
}: GrantFormProps) {
  const [subject, setSubject] = useState<GrantSubject | null>(
    initial?.subject ?? defaultSubject ?? null,
  );
  const [scope, setScope] = useState<GrantScope>(
    initial?.scope ?? (passthrough ? { kind: 'full' } : { kind: 'risk', risk: 'read' }),
  );
  const [expiresOn, setExpiresOn] = useState(initial?.expiresOn ?? '');
  const [filter, setFilter] = useState('');
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);

  // Changing the shape of a grant writes a new grant, which is confirmed like a fresh one.
  const baseline =
    initial && !initial.converted && initial.scope.kind === scope.kind ? initial.scope : null;
  const needsConfirm = needsDestructiveConfirmation(tools, baseline, scope, passthrough);
  const confirmed = !needsConfirm || typed === serverSlug;
  const canSave = subject !== null && !isScopeEmpty(scope) && confirmed && !pending;

  async function save() {
    if (!subject) return;
    setPending(true);
    setError(null);
    try {
      const result = await onSubmit({
        subject: { kind: subject.kind, id: subject.id },
        scope,
        expiresOn: expiresOn || null,
        ...(needsConfirm && { confirmSlug: typed }),
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      onClose();
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Drawer.Header>
        <Drawer.Heading>{initial ? 'Edit grant' : 'Add grant'}</Drawer.Heading>
        {serverName ? <p className="text-sm text-muted">{serverName}</p> : null}
      </Drawer.Header>
      <Drawer.Body>
        <div className="flex flex-col gap-6 p-0.5">
          <SubjectPicker
            subjects={subjects}
            value={subject}
            onChange={setSubject}
            isDisabled={Boolean(initial)}
          />

          <RadioGroup
            aria-label="Scope"
            value={scope.kind}
            onChange={(kind) => {
              if (kind === 'full') setScope({ kind: 'full' });
              else if (kind === 'risk')
                setScope({ kind: 'risk', risk: scope.kind === 'risk' ? scope.risk : 'read' });
              else setScope({ kind: 'tools', tools: scope.kind === 'tools' ? scope.tools : [] });
            }}
            className="gap-2"
          >
            <Label>Scope</Label>
            {(passthrough ? PASSTHROUGH_SCOPE_KINDS : SCOPE_KINDS).map((option) => (
              <Radio key={option.id} value={option.id}>
                <Radio.Content>
                  <Radio.Control>
                    <Radio.Indicator />
                  </Radio.Control>
                  <span className="font-medium">{option.label}</span>
                </Radio.Content>
                <Description className="ml-6">{option.hint}</Description>
              </Radio>
            ))}
          </RadioGroup>

          {scope.kind === 'risk' ? (
            <RadioGroup
              aria-label="Highest risk level"
              orientation="horizontal"
              value={scope.risk}
              onChange={(risk) => setScope({ kind: 'risk', risk: risk as Risk })}
              className="ml-6 gap-4"
            >
              {RISKS.map((risk) => (
                <Radio key={risk} value={risk}>
                  <Radio.Content>
                    <Radio.Control>
                      <Radio.Indicator />
                    </Radio.Control>
                    {RISK_LABEL[risk]}
                  </Radio.Content>
                </Radio>
              ))}
            </RadioGroup>
          ) : null}

          {scope.kind === 'tools' ? (
            <ToolChecklist
              tools={tools}
              selected={scope.tools}
              filter={filter}
              onFilter={setFilter}
              onChange={(names) => setScope({ kind: 'tools', tools: names })}
            />
          ) : null}

          <TextField
            type="date"
            value={expiresOn}
            onChange={setExpiresOn}
            aria-describedby="grant-expiry-hint"
          >
            <Label>Expires (optional)</Label>
            <Input min={today} />
            <Description id="grant-expiry-hint">
              Last day the grant works, in UTC. Leave empty for no expiry.
            </Description>
          </TextField>

          {subject?.kind === 'user' && subject.id === selfUserId ? (
            <Alert status="warning">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>You are granting access to yourself</Alert.Title>
                <Alert.Description>
                  A self-grant is explicit and written to the audit log. The admin role itself never
                  gives MCP access.
                </Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}

          {needsConfirm ? (
            <Alert status="danger">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>
                  {passthrough
                    ? 'This grant gives full access to the remote server'
                    : 'This grant allows destructive tools'}
                </Alert.Title>
                <Alert.Description>
                  {passthrough
                    ? 'The gateway cannot tell the tools of a remote server apart, so everything counts as destructive. They can delete or irreversibly change things on the server.'
                    : 'Destructive tools can delete or irreversibly change things on the server.'}
                </Alert.Description>
                <TextField className="mt-3" value={typed} onChange={setTyped} autoComplete="off">
                  <Label>
                    Type <code className="rounded bg-default px-1 font-mono">{serverSlug}</code> to
                    confirm
                  </Label>
                  <Input autoCapitalize="off" spellCheck={false} />
                </TextField>
              </Alert.Content>
            </Alert>
          ) : null}

          {error ? (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          ) : null}
        </div>
      </Drawer.Body>
      <Drawer.Footer className="flex-col items-stretch gap-3 sm:flex-col">
        <PreviewLine subject={subject} scope={scope} preview={preview} passthrough={passthrough} />
        <div className="flex justify-end gap-2">
          <Button variant="tertiary" onPress={onClose} isDisabled={pending}>
            Cancel
          </Button>
          <Button onPress={save} isDisabled={!canSave} isPending={pending}>
            {initial ? 'Save grant' : 'Add grant'}
          </Button>
        </div>
      </Drawer.Footer>
    </>
  );
}

function SubjectPicker({
  subjects,
  value,
  onChange,
  isDisabled,
}: {
  subjects: GrantSubject[];
  value: GrantSubject | null;
  onChange: (subject: GrantSubject | null) => void;
  isDisabled: boolean;
}) {
  const keyOf = (s: Pick<GrantSubject, 'kind' | 'id'>) => `${s.kind}:${s.id}`;
  const users = subjects.filter((s) => s.kind === 'user');
  const groups = subjects.filter((s) => s.kind === 'group');

  function item(subject: GrantSubject) {
    const Icon = subject.kind === 'user' ? User : UsersRound;
    return (
      <ListBox.Item key={keyOf(subject)} id={keyOf(subject)} textValue={subject.label}>
        <Icon className="size-4 text-muted" aria-hidden />
        <div className="flex min-w-0 flex-col">
          <Label>{subject.label}</Label>
          {subject.detail ? <Description>{subject.detail}</Description> : null}
        </div>
        <ListBox.ItemIndicator />
      </ListBox.Item>
    );
  }

  return (
    <ComboBox
      selectedKey={value ? keyOf(value) : null}
      onSelectionChange={(key: Key | null) =>
        onChange(subjects.find((s) => keyOf(s) === key) ?? null)
      }
      isDisabled={isDisabled}
      menuTrigger="focus"
    >
      <Label>User or group</Label>
      <ComboBox.InputGroup>
        <Input placeholder="Search users and groups…" />
        <ComboBox.Trigger />
      </ComboBox.InputGroup>
      <ComboBox.Popover>
        <ListBox>
          {users.length > 0 ? (
            <ListBox.Section>
              <Header>Users</Header>
              {users.map(item)}
            </ListBox.Section>
          ) : null}
          {groups.length > 0 ? (
            <ListBox.Section>
              <Header>Groups</Header>
              {groups.map(item)}
            </ListBox.Section>
          ) : null}
        </ListBox>
      </ComboBox.Popover>
    </ComboBox>
  );
}

function ToolChecklist({
  tools,
  selected,
  filter,
  onFilter,
  onChange,
}: {
  tools: GrantTool[];
  selected: string[];
  filter: string;
  onFilter: (value: string) => void;
  onChange: (names: string[]) => void;
}) {
  const visible = useMemo(() => filterTools(tools, filter), [tools, filter]);
  const groups = groupToolsByRisk(visible);
  const chosen = new Set(selected);

  function toggle(name: string, on: boolean) {
    const next = new Set(chosen);
    if (on) next.add(name);
    else next.delete(name);
    onChange([...next]);
  }

  return (
    <div className="flex flex-col gap-3">
      <TextField value={filter} onChange={onFilter} aria-label="Filter tools">
        <Input type="search" placeholder="Filter tools…" />
      </TextField>
      <div role="group" aria-label="Shortcuts" className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          onPress={() => onChange(applyShortcut(tools, selected, 'all-read'))}
        >
          + all read
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onPress={() => onChange(applyShortcut(tools, selected, 'all-write'))}
        >
          + all write
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onPress={() => onChange(applyShortcut(tools, selected, 'all-destructive'))}
        >
          + all destructive
        </Button>
        <Button size="sm" variant="tertiary" onPress={() => onChange([])}>
          Clear
        </Button>
      </div>

      <div
        className="max-h-80 shrink-0 overflow-y-auto rounded-lg border border-border"
        tabIndex={0}
        role="region"
        aria-label="Tools"
      >
        {groups.length === 0 ? (
          <p className="p-4 text-sm text-muted">No tools match “{filter}”.</p>
        ) : (
          groups.map((group) => (
            <fieldset key={group.risk} className="border-b border-separator last:border-b-0">
              <legend className="sticky top-0 z-10 flex w-full items-center gap-2 bg-background-secondary px-3 py-1.5 text-xs font-medium text-muted">
                <RiskBadge risk={group.risk} />
                {group.tools.length} {group.tools.length === 1 ? 'tool' : 'tools'}
              </legend>
              <ul>
                {group.tools.map((tool) => (
                  <li key={tool.name} className={cn('px-3 py-1.5', tool.disabled && 'opacity-60')}>
                    <Checkbox
                      isSelected={chosen.has(tool.name) && !tool.disabled}
                      isDisabled={tool.disabled}
                      onChange={(on) => toggle(tool.name, on)}
                    >
                      <Checkbox.Content>
                        <Checkbox.Control>
                          <Checkbox.Indicator />
                        </Checkbox.Control>
                        <span className="flex min-w-0 flex-col">
                          <span className="text-sm text-foreground">{tool.title}</span>
                          <span className="font-mono text-xs break-all text-muted">
                            {tool.name}
                          </span>
                          {tool.disabled ? (
                            <span className="text-xs text-muted">Disabled on this server</span>
                          ) : null}
                        </span>
                      </Checkbox.Content>
                    </Checkbox>
                  </li>
                ))}
              </ul>
            </fieldset>
          ))
        )}
      </div>
    </div>
  );
}

type PreviewState = { key: string; preview: GrantPreview | null };

function PreviewLine({
  subject,
  scope,
  preview,
  passthrough,
}: {
  subject: GrantSubject | null;
  scope: GrantScope;
  preview: GrantPreviewFn;
  passthrough: boolean;
}) {
  const key = JSON.stringify([subject?.kind, subject?.id, scope]);
  const [state, setState] = useState<PreviewState | null>(null);

  useEffect(() => {
    if (!subject) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      preview({ subject: subject ? { kind: subject.kind, id: subject.id } : null, scope })
        .then((result) => {
          if (!cancelled) setState({ key, preview: result });
        })
        .catch(() => {
          if (!cancelled) setState({ key, preview: null });
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `key` captures subject and scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, preview]);

  const current = state?.key === key ? state : null;
  let text: string;
  if (!subject) text = 'Choose a user or group to see what this grant allows.';
  else if (!current) text = 'Calculating…';
  else if (!current.preview) text = 'Could not calculate the effect of this grant.';
  else
    text = passthrough ? formatPassthroughPreview(current.preview) : formatPreview(current.preview);

  return (
    <p
      role="status"
      aria-live="polite"
      className="rounded-lg bg-background-secondary px-3 py-2 text-sm text-foreground"
    >
      {text}
    </p>
  );
}
