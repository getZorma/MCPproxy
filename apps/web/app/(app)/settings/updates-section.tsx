'use client';

import { Alert, Button } from '@heroui/react';
import { Download, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useWithCsrf } from '@/components/csrf';
import { ConfirmDialog } from '@/components/dialogs/confirm-dialog';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { Section } from '@/components/ui/section';
import { StatusDot } from '@/components/ui/status-dot';
import type { UpdateOverview } from '@/lib/server/updates';
import { checkForUpdates, startUpdate } from './update-actions';

const POLL_MS = 3000;

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * Shows the installed and the newest version and installs an update on request. The app restarts
 * while an update runs, so the section polls a plain route (not a Server Action) and tolerates
 * failed requests until the update has finished; when the new version answers, the page reloads
 * to pick up the new build.
 */
export function UpdatesSection({ initial }: { initial: UpdateOverview }) {
  const withCsrf = useWithCsrf();
  const { run, dialog } = useReauthRetry(
    'Installing an update replaces the running gateway. Confirm your password and code to continue.',
  );
  const [overview, setOverview] = useState(initial);
  const [confirm, setConfirm] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  /** After the start: the version the update began from, and when. */
  const [started, setStarted] = useState<{ from: string | null; at: number } | null>(null);
  const [lastPollAt, setLastPollAt] = useState(0);

  const job = overview.updater.status;
  const finished =
    started !== null && lastPollAt > started.at && job !== null && job.state !== 'running';
  const running = job?.state === 'running' || (started !== null && !finished);

  // The page renders without waiting for GitHub: fetch the first result here.
  const needsFirstCheck = initial.checkedAt === null && initial.error === null;
  useEffect(() => {
    if (!needsFirstCheck) return;
    let stop = false;
    fetch('/api/admin/update', { cache: 'no-store' })
      .then((res) => (res.ok ? (res.json() as Promise<UpdateOverview>) : null))
      .then((next) => {
        if (next && !stop) setOverview(next);
      })
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [needsFirstCheck]);

  useEffect(() => {
    if (!running) return;
    let stop = false;
    const poll = async () => {
      try {
        const res = await fetch('/api/admin/update', { cache: 'no-store' });
        if (!res.ok) return; // restarting, or the session ended: try again
        const next = (await res.json()) as UpdateOverview;
        if (stop) return;
        setOverview(next);
        setLastPollAt(Date.now());
      } catch {
        // The app restarts during an update.
      }
    };
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [running]);

  // The new version answers: reload, so that the page and its scripts come from the new build.
  const installed = overview.current;
  useEffect(() => {
    if (started && started.from !== null && installed !== started.from) window.location.reload();
  }, [started, installed]);

  async function check() {
    setChecking(true);
    setCheckError(null);
    try {
      const result = await checkForUpdates(withCsrf({}));
      if (result.ok) setOverview(result.data);
      else setCheckError(result.message);
    } catch {
      setCheckError('Something went wrong. Please try again.');
    } finally {
      setChecking(false);
    }
  }

  async function apply() {
    const result = await run(() => startUpdate(withCsrf({})));
    if (result.ok) {
      setStarted({ from: overview.current, at: Date.now() });
      setOverview((prev) => ({
        ...prev,
        updater: {
          ...prev.updater,
          status: { state: 'running', startedAt: null, finishedAt: null, log: '' },
        },
      }));
    }
    return result;
  }

  const canApply = overview.available && overview.updater.reachable;

  return (
    <Section
      title="Updates"
      description="Install new versions of the gateway. The database is backed up before every update; migrations run when the new version starts."
      actions={
        <Button
          size="sm"
          variant="secondary"
          onPress={check}
          isPending={checking}
          isDisabled={running}
        >
          <RefreshCw className="size-4" aria-hidden /> Check for updates
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted">Installed</dt>
          <dd className="text-foreground">
            {overview.current === null
              ? 'unknown'
              : overview.current === 'dev'
                ? 'development build'
                : overview.current}
          </dd>
          <dt className="text-muted">Newest version</dt>
          <dd className="text-foreground">
            {overview.latest ?? 'unknown'}
            {overview.publishedAt ? (
              <span className="text-muted"> · published {formatDate(overview.publishedAt)}</span>
            ) : null}
            {overview.releaseUrl ? (
              <>
                {' · '}
                <a
                  className="underline underline-offset-2"
                  href={overview.releaseUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  Release on GitHub
                </a>
              </>
            ) : null}
          </dd>
        </dl>

        {checkError ? (
          <p role="alert" className="text-sm text-danger">
            {checkError}
          </p>
        ) : null}

        {running ? (
          <div className="flex flex-col gap-2" role="status">
            <StatusDot
              status="degraded"
              label="Update running – the dashboard and the MCP endpoints are briefly unavailable"
            />
            {job?.log ? <Log text={job.log} /> : null}
          </div>
        ) : overview.available ? (
          <StatusDot status="degraded" label={`Update to ${overview.latest} available`} />
        ) : overview.latest ? (
          <StatusDot
            status={overview.current === 'dev' || overview.current === null ? 'unknown' : 'healthy'}
            label={
              overview.current === 'dev' || overview.current === null
                ? 'Version cannot be compared'
                : 'The gateway is up to date'
            }
          />
        ) : null}

        {overview.error && !running ? <p className="text-sm text-muted">{overview.error}</p> : null}

        {!running && job?.state === 'failed' ? (
          <div className="flex flex-col gap-2">
            <Alert status="warning">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Title>The last update failed</Alert.Title>
                <Alert.Description>
                  The previous version keeps running as far as the app is reachable; the database
                  backup is in the <code>backups</code> folder of the installation. Output of the
                  update:
                </Alert.Description>
              </Alert.Content>
            </Alert>
            <Log text={job.log || '(no output)'} />
          </div>
        ) : null}

        {!running && started !== null && job?.state === 'succeeded' ? (
          <p role="status" className="text-sm text-success">
            The update finished.
          </p>
        ) : null}

        {!running && overview.available && overview.notes ? (
          <details className="text-sm">
            <summary className="cursor-pointer text-foreground">
              What is new in {overview.latest}
            </summary>
            <Log text={overview.notes} />
          </details>
        ) : null}

        {!running && !overview.updater.reachable ? (
          <Alert status="default">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Title>Updating from the dashboard is not possible</Alert.Title>
              <Alert.Description>
                {overview.updater.error ?? 'The updater service cannot be reached.'} On the server,{' '}
                <code>./setup.sh update</code> in the installation folder updates the gateway.
                {overview.updater.configured ? null : (
                  <>
                    {' '}
                    <code>./setup.sh --updater</code> switches the updater service on.
                  </>
                )}
              </Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}

        {!running && canApply ? (
          <div>
            <Button variant="primary" onPress={() => setConfirm(true)}>
              <Download className="size-4" aria-hidden /> Update to {overview.latest}
            </Button>
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        isOpen={confirm}
        onOpenChange={setConfirm}
        title={`Update to ${overview.latest ?? 'the newest version'}?`}
        description={
          <div className="space-y-2">
            <p>
              The database is backed up first (folder <code>backups</code> in the installation
              folder), then the new images are pulled and the services restart.
            </p>
            <p className="text-muted">
              The dashboard and all MCP endpoints are unavailable for a minute or two. This page
              reloads itself afterwards.
            </p>
          </div>
        }
        confirmLabel="Update now"
        onConfirm={apply}
      />
      {dialog}
    </Section>
  );
}

function Log({ text }: { text: string }) {
  return (
    <pre className="mt-2 max-h-64 overflow-auto rounded-lg border border-border bg-background-secondary p-3 font-mono text-xs whitespace-pre-wrap text-foreground">
      {text}
    </pre>
  );
}
