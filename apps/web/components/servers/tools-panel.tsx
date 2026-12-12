'use client';

import { Alert, Button, Switch } from '@heroui/react';
import { inputVariants } from '@heroui/styles';
import type { InstanceToolDto } from '@zorma/core';
import type { Risk } from '@zorma/shared';
import { useId, useState } from 'react';
import {
  probeServer,
  setServerMaxRisk,
  setServerTool,
  setServerToolsByRisk,
} from '@/app/(app)/servers/actions';
import { useWithCsrf } from '@/components/csrf';
import { ConfirmDialog } from '@/components/dialogs/confirm-dialog';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { cn } from '@/components/ui/cn';
import { RiskBadge } from '@/components/ui/risk-badge';
import { Section } from '@/components/ui/section';
import { RISK_CAP_TEXT, RISK_ORDER, blockedByCap, groupToolsByRisk } from '@/lib/ui/server-view';
import type { ProbeView } from '@/lib/ui/probe';

export interface ToolsPanelProps {
  serverId: string;
  maxRisk: Risk;
  tools: InstanceToolDto[];
}

type Capability = ProbeView['capabilities'][number];

/** Tool catalogue of one server: switches, the bulk "disable destructive" and the risk cap. */
export function ToolsPanel({
  serverId,
  maxRisk: initialCap,
  tools: initialTools,
}: ToolsPanelProps) {
  const withCsrf = useWithCsrf();
  // Switching write or destructive tools back on and raising the cap re-activate existing
  // grants, so the service asks for a fresh confirmation; switching off and lowering never do.
  const gate = useReauthRetry('Giving this server more reach needs a fresh confirmation.');
  const capId = useId();
  const [tools, setTools] = useState(initialTools);
  const [cap, setCap] = useState<Risk>(initialCap);
  const [capSaved, setCapSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<Map<string, Capability> | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);

  const destructive = tools.filter((t) => t.risk === 'destructive');
  const destructiveOn = destructive.filter((t) => t.enabled).length;
  const enabledCount = tools.filter((t) => t.enabled).length;

  async function toggle(tool: InstanceToolDto, enabled: boolean) {
    setError(null);
    setTools((current) => current.map((t) => (t.name === tool.name ? { ...t, enabled } : t)));
    try {
      const result = await gate.run(() =>
        setServerTool(withCsrf({ id: serverId, tool: tool.name, enabled })),
      );
      if (!result.ok) throw new Error(result.message);
    } catch (caught) {
      setTools((current) =>
        current.map((t) => (t.name === tool.name ? { ...t, enabled: !enabled } : t)),
      );
      setError(
        caught instanceof Error && caught.message
          ? caught.message
          : 'Something went wrong. Please try again.',
      );
    }
  }

  async function changeCap(next: Risk) {
    const previous = cap;
    setCap(next);
    setCapSaved(false);
    setError(null);
    try {
      const result = await gate.run(() =>
        setServerMaxRisk(withCsrf({ id: serverId, maxRisk: next })),
      );
      if (!result.ok) throw new Error(result.message);
      setCapSaved(true);
    } catch (caught) {
      setCap(previous);
      setError(
        caught instanceof Error ? caught.message : 'Something went wrong. Please try again.',
      );
    }
  }

  async function checkToken() {
    setChecking(true);
    setCheckNote(null);
    try {
      const result = await probeServer(withCsrf({ id: serverId }));
      if (!result.ok) {
        setCheckNote(result.message);
      } else if (result.data.capabilities.length === 0) {
        setCapabilities(null);
        setCheckNote(
          result.data.ok
            ? 'The connection works, but this connector does not report per-tool privileges.'
            : result.data.message,
        );
      } else {
        setCapabilities(new Map(result.data.capabilities.map((c) => [c.tool, c])));
        setCheckNote(result.data.message);
      }
    } catch {
      setCheckNote('Something went wrong. Please try again.');
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="space-y-5">
      {error ? (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{error}</Alert.Title>
          </Alert.Content>
        </Alert>
      ) : null}

      <Section
        title="Risk cap"
        description="The highest risk level that can run on this server. It wins over every grant."
      >
        <div className="flex max-w-xl flex-col gap-1.5">
          <label htmlFor={capId} className="text-sm font-medium">
            Highest allowed risk
          </label>
          <select
            id={capId}
            value={cap}
            onChange={(event) => void changeCap(event.target.value as Risk)}
            className={cn(inputVariants({}), 'h-9 w-full py-0 sm:w-72')}
          >
            {RISK_ORDER.map((risk) => (
              <option key={risk} value={risk}>
                {RISK_CAP_TEXT[risk].label}
              </option>
            ))}
          </select>
          <p className="text-sm text-muted">
            {RISK_CAP_TEXT[cap].hint} Even a grant for a single named tool cannot exceed the cap.
          </p>
          <p role="status" className="min-h-5 text-sm text-success">
            {capSaved ? 'Saved' : ''}
          </p>
        </div>
      </Section>

      <Section
        title="Tools"
        description={`${enabledCount} of ${tools.length} tools are switched on. A switched-off tool is hidden from everyone and cannot be called, whatever the grants say.`}
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              isPending={checking}
              onPress={() => void checkToken()}
            >
              Check token permissions
            </Button>
            {destructive.length > 0 ? (
              destructiveOn > 0 ? (
                <ConfirmDialog
                  trigger={
                    <Button size="sm" variant="danger-soft">
                      Disable all destructive
                    </Button>
                  }
                  title="Disable all destructive tools?"
                  description={`${destructiveOn} destructive ${destructiveOn === 1 ? 'tool is' : 'tools are'} switched off for everyone on this server. Access granted to them stops working. You can switch them back on at any time.`}
                  confirmLabel="Disable destructive tools"
                  variant="danger"
                  onConfirm={async () => {
                    const result = await setServerToolsByRisk(
                      withCsrf({ id: serverId, risks: ['destructive' as const], enabled: false }),
                    );
                    if (result.ok) {
                      setTools((current) =>
                        current.map((t) =>
                          t.risk === 'destructive' ? { ...t, enabled: false } : t,
                        ),
                      );
                    }
                    return result;
                  }}
                />
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  onPress={async () => {
                    const result = await gate.run(() =>
                      setServerToolsByRisk(
                        withCsrf({ id: serverId, risks: ['destructive' as const], enabled: true }),
                      ),
                    );
                    if (result.ok) {
                      setTools((current) =>
                        current.map((t) =>
                          t.risk === 'destructive' ? { ...t, enabled: true } : t,
                        ),
                      );
                    } else {
                      setError(result.message);
                    }
                  }}
                >
                  Enable all destructive
                </Button>
              )
            ) : null}
          </>
        }
      >
        {checkNote ? (
          <p role="status" className="mb-4 text-sm text-muted">
            {checkNote}
          </p>
        ) : null}
        <div className="space-y-6">
          {groupToolsByRisk(tools).map((group) => (
            <div key={group.risk} className="space-y-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <RiskBadge risk={group.risk} />
                <span className="text-muted">
                  {group.tools.length} {group.tools.length === 1 ? 'tool' : 'tools'}
                </span>
              </h3>
              <ul className="divide-y divide-separator rounded-lg border border-border">
                {group.tools.map((tool) => {
                  const blocked = blockedByCap(tool.risk, cap);
                  const capability = capabilities?.get(tool.name);
                  return (
                    <li key={tool.name} className="flex items-start gap-3 px-3 py-2.5">
                      <Switch
                        aria-label={`${tool.title} (${tool.name})`}
                        isSelected={tool.enabled}
                        onChange={(enabled) => void toggle(tool, enabled)}
                        className="mt-0.5"
                      >
                        <Switch.Content>
                          <Switch.Control>
                            <Switch.Thumb />
                          </Switch.Control>
                        </Switch.Content>
                      </Switch>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="text-sm font-medium text-foreground">
                          {tool.title}{' '}
                          <code className="font-mono text-xs font-normal text-muted">
                            {tool.name}
                          </code>
                        </p>
                        {tool.description ? (
                          <p className="line-clamp-2 text-sm text-muted">{tool.description}</p>
                        ) : null}
                        {blocked ? (
                          <p className="text-xs text-warning">
                            Blocked by the risk cap ({RISK_CAP_TEXT[cap].label.toLowerCase()}).
                          </p>
                        ) : null}
                        {capability && capability.status !== 'allowed' ? (
                          <p className="text-xs text-warning">
                            {capability.status === 'partial'
                              ? 'The token may use this on some objects only'
                              : 'The token lacks privileges for this'}
                            {capability.missing.length > 0
                              ? `: ${capability.missing.join(', ')}`
                              : ''}
                          </p>
                        ) : capability ? (
                          <p className="text-xs text-success">
                            The token has the privileges for this.
                          </p>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </Section>
      {gate.dialog}
    </div>
  );
}
