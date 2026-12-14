'use client';

import { Alert, Button } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { DescriptionList, Section } from '@/components/ui/section';
import { PASSTHROUGH_RULE, PASSTHROUGH_RULE_OWN, passthroughToolsText } from '@/lib/ui/passthrough';
import type { ProbeView } from '@/lib/ui/probe';
import { RISK_CAP_TEXT } from '@/lib/ui/server-view';
import type { ServerScope } from '@/lib/ui/server-scope';
import type { Risk } from '@zorma/shared';
import { useServerActions, type ServerRef } from './server-actions';

export interface PassthroughToolsPanelProps {
  server: ServerRef;
  /** Admin servers (default) or the signed-in user's own. */
  scope?: ServerScope;
  maxRisk: Risk;
}

/**
 * The Tools tab of a remote MCP server: there is no catalogue to switch, so it explains how the
 * tools are handled, shows what the remote server reports on request, and flags a risk cap that
 * would shut everybody out.
 */
export function PassthroughToolsPanel({
  server,
  scope = 'admin',
  maxRisk,
}: PassthroughToolsPanelProps) {
  const router = useRouter();
  const own = scope === 'own';
  const actions = useServerActions(scope, server);
  const gate = useReauthRetry('Raising the risk cap needs a fresh confirmation.');
  const [checking, setChecking] = useState(false);
  const [view, setView] = useState<ProbeView | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  async function check() {
    setChecking(true);
    setCheckError(null);
    try {
      const result = await actions.probe();
      if (result.ok) setView(result.data);
      else setCheckError(result.message);
    } catch {
      setCheckError('Something went wrong. Please try again.');
    } finally {
      setChecking(false);
    }
  }

  async function resetCap() {
    setResetting(true);
    setResetError(null);
    try {
      const result = await gate.run(() => actions.setMaxRisk('destructive'));
      if (result.ok) router.refresh();
      else setResetError(result.message);
    } catch {
      setResetError('Something went wrong. Please try again.');
    } finally {
      setResetting(false);
    }
  }

  return (
    <div className="space-y-5">
      {maxRisk !== 'destructive' ? (
        <Alert status="warning" data-testid="cap-warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>
              The risk cap is “{RISK_CAP_TEXT[maxRisk].label}”: nobody can use this server
            </Alert.Title>
            <Alert.Description>
              The tools of a passed-through server count as destructive, so a lower cap blocks every
              call{own ? '' : ', whatever the grants say'}. Reset the cap to open the server again.
            </Alert.Description>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button size="sm" isPending={resetting} onPress={() => void resetCap()}>
                Reset cap to “{RISK_CAP_TEXT.destructive.label}”
              </Button>
              {resetError ? (
                <p role="alert" className="text-sm text-danger">
                  {resetError}
                </p>
              ) : null}
            </div>
          </Alert.Content>
        </Alert>
      ) : null}

      <Section
        title="Tools"
        description="Served by the remote MCP server, passed through unchanged."
        actions={
          <Button size="sm" variant="secondary" isPending={checking} onPress={() => void check()}>
            Check the remote server
          </Button>
        }
      >
        <div className="space-y-4">
          <p className="text-sm">{passthroughToolsText(own)}</p>
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
            <li>There is no list of tools here and nothing to switch on or off.</li>
            <li>Whoever may use the server can call every tool the remote server offers.</li>
            <li>
              {own
                ? 'To stop access, disable the server or revoke the token.'
                : 'To take access away, remove the grants or disable the server.'}
            </li>
          </ul>

          {checkError ? (
            <Alert status="danger">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>The check could not run</Alert.Title>
                <Alert.Description>{checkError}</Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}
          {view && view.ok ? (
            <div className="space-y-3" data-testid="remote-facts">
              <p role="status" className="text-sm text-success">
                {view.message}
              </p>
              {view.facts.length > 0 ? (
                <DescriptionList
                  items={view.facts.map((fact) => ({ term: fact.label, description: fact.value }))}
                />
              ) : null}
              {view.warnings.map((warning) => (
                <Alert key={warning.code} status="warning">
                  <Alert.Indicator />
                  <Alert.Content>
                    <Alert.Description>{warning.message}</Alert.Description>
                  </Alert.Content>
                </Alert>
              ))}
            </div>
          ) : null}
          {view && !view.ok ? (
            <Alert status="danger">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>The remote server could not be checked</Alert.Title>
                <Alert.Description>{view.message}</Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}
        </div>
      </Section>

      <Section title="Risk cap" description="Not offered for a passed-through server.">
        <p className="text-sm text-muted">{own ? PASSTHROUGH_RULE_OWN : PASSTHROUGH_RULE}</p>
      </Section>
      {gate.dialog}
    </div>
  );
}
