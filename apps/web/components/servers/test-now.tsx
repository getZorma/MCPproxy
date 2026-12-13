'use client';

import { Alert, Button } from '@heroui/react';
import { useState } from 'react';
import type { ProbeView } from '@/lib/ui/probe';
import type { ServerScope } from '@/lib/ui/server-scope';
import { ProbeChecklist } from '@/components/probe-checklist';
import { ProbeResult } from './probe-result';
import { useServerActions, type ServerRef } from './server-actions';

export interface TestNowProps {
  server: ServerRef;
  /** Admin servers (default) or the signed-in user's own. */
  scope?: ServerScope;
  /** Called with every finished test, e.g. to show capability details elsewhere. */
  onResult?: (view: ProbeView) => void;
  label?: string;
}

/** Runs the connection test of a stored server and shows the outcome below the button. */
export function TestNow({ server, scope = 'admin', onResult, label = 'Test now' }: TestNowProps) {
  const actions = useServerActions(scope, server);
  const [pending, setPending] = useState(false);
  const [view, setView] = useState<ProbeView | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setPending(true);
    setError(null);
    try {
      const result = await actions.probe();
      if (result.ok) {
        setView(result.data);
        onResult?.(result.data);
      } else {
        setError(result.message);
      }
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-4">
      <Button variant="secondary" isPending={pending} onPress={() => void run()}>
        {label}
      </Button>
      {pending ? (
        <ProbeChecklist
          steps={[
            { id: 'dns_tcp', status: 'running' },
            { id: 'tls', status: 'pending' },
            { id: 'auth', status: 'pending' },
            { id: 'privileges', status: 'pending' },
            { id: 'version', status: 'pending' },
          ]}
        />
      ) : null}
      {error ? (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>The test could not run</Alert.Title>
            <Alert.Description>{error}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {view && !pending ? <ProbeResult view={view} /> : null}
    </div>
  );
}
