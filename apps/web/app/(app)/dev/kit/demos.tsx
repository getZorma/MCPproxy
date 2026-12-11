'use client';

import { Button } from '@heroui/react';
import { useState } from 'react';
import type { ActionResult } from '@/lib/actions/action';
import { GrantDrawer } from '@/components/grants/grant-drawer';
import { ConfirmDialog } from '@/components/dialogs/confirm-dialog';
import { ReauthDialog } from '@/components/dialogs/reauth-dialog';
import {
  ConnectionSecurityFieldset,
  DEFAULT_TLS_VALUE,
} from '@/components/forms/connection-security-fieldset';
import { SchemaForm } from '@/components/forms/schema-form';
import { SecretReveal } from '@/components/ui/secret-reveal';
import { hostOf, validateTls } from '@/lib/ui/tls';
import type { FormPayload } from '@/lib/ui/schema-form';
import { SAMPLE_FIELDS, SAMPLE_SUBJECTS, SAMPLE_TOOLS, samplePreview } from './sample-data';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fakeOk(): Promise<ActionResult<null>> {
  await wait(600);
  return { ok: true, data: null };
}

export function ConfirmDemo() {
  const [last, setLast] = useState('');
  return (
    <div className="flex flex-wrap items-center gap-3">
      <ConfirmDialog
        trigger={<Button variant="secondary">Disable server…</Button>}
        title="Disable this server?"
        description="Clients get a 404 until you enable it again. Grants are kept."
        confirmLabel="Disable"
        onConfirm={async () => {
          const result = await fakeOk();
          setLast('Disabled');
          return result;
        }}
      />
      <ConfirmDialog
        trigger={<Button variant="danger">Delete server…</Button>}
        title="Delete proxmox-lab?"
        description="The API token is wiped and the slug stays reserved. This cannot be undone."
        confirmLabel="Delete server"
        variant="danger"
        confirmText="proxmox-lab"
        onConfirm={async () => {
          await wait(500);
          return {
            ok: false,
            code: 'conflict',
            message: 'Sample failure: 3 active tokens still reference this server.',
          };
        }}
      />
      <span role="status" className="text-sm text-muted">
        {last}
      </span>
    </div>
  );
}

export function ReauthDemo() {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <div className="flex items-center gap-3">
      <Button variant="secondary" onPress={() => setOpen(true)}>
        Ask for re-authentication
      </Button>
      <ReauthDialog
        isOpen={open}
        onOpenChange={setOpen}
        reason="Creating a token needs a recent password and code check. Any 6-digit code works in this demo, except 000000."
        onReauth={async ({ code }) => {
          await wait(500);
          return code === '000000'
            ? {
                ok: false,
                code: 'unauthenticated',
                message: 'That code is not valid.',
              }
            : { ok: true, data: null };
        }}
        onSuccess={() => setDone(true)}
      />
      <span role="status" className="text-sm text-muted">
        {done ? 'Re-authenticated for 5 minutes' : ''}
      </span>
    </div>
  );
}

export function SecretDemo() {
  const [secret, setSecret] = useState<string | null>(null);
  if (!secret) {
    return (
      <Button
        variant="secondary"
        onPress={() => setSecret('zm_pat_Zk3qT9vL0cX2mRw8YhB5nJd7sA4eUf1G')}
      >
        Create sample token
      </Button>
    );
  }
  return <SecretReveal secret={secret} onDismiss={() => setSecret(null)} />;
}

export function SchemaFormDemo({ mode }: { mode: 'create' | 'edit' }) {
  const [tls, setTls] = useState(DEFAULT_TLS_VALUE);
  const [tlsErrors, setTlsErrors] = useState<Record<string, string>>({});
  const [lastPayload, setLastPayload] = useState<string>('');
  const [baseUrl] = useState('https://pve.example.test:8006');

  async function submit(payload: FormPayload): Promise<ActionResult<null>> {
    if (mode === 'create') {
      const errors = validateTls(tls);
      setTlsErrors(errors);
      if (Object.keys(errors).length > 0) {
        return {
          ok: false,
          code: 'validation_failed',
          message: 'Fix the connection security settings.',
        };
      }
    }
    await wait(500);
    // Never display secret values; the demo only shows which ones were sent.
    setLastPayload(
      JSON.stringify(
        {
          config: payload.config,
          secretsSent: Object.keys(payload.secrets),
          tls: mode === 'create' ? tls.mode : undefined,
        },
        null,
        2,
      ),
    );
    return { ok: true, data: null };
  }

  return (
    <div className="space-y-4">
      <SchemaForm
        fields={SAMPLE_FIELDS}
        initial={
          mode === 'edit'
            ? { baseUrl, tokenId: 'svc-mcp@pve!gateway', timeoutSeconds: 45, realm: 'pve' }
            : undefined
        }
        secretsSet={mode === 'edit' ? ['tokenSecret'] : []}
        onSubmit={submit}
        submitLabel={mode === 'edit' ? 'Save changes' : 'Create server'}
      >
        {mode === 'create' ? (
          <ConnectionSecurityFieldset
            value={tls}
            onChange={setTls}
            host={hostOf(baseUrl)}
            errors={tlsErrors}
          />
        ) : null}
      </SchemaForm>
      {lastPayload ? (
        <pre
          className="overflow-x-auto rounded-lg bg-background-secondary p-3 text-xs"
          aria-label="Submitted payload"
        >
          {lastPayload}
        </pre>
      ) : null}
    </div>
  );
}

export function GrantDemo() {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  return (
    <div className="flex flex-wrap gap-3">
      <Button
        variant="secondary"
        onPress={() => {
          setEditing(false);
          setOpen(true);
        }}
      >
        Add grant
      </Button>
      <Button
        variant="secondary"
        onPress={() => {
          setEditing(true);
          setOpen(true);
        }}
      >
        Edit sample grant
      </Button>
      <GrantDrawer
        key={editing ? 'edit' : 'new'}
        isOpen={open}
        onOpenChange={setOpen}
        serverSlug="proxmox-lab"
        serverName="Proxmox lab"
        subjects={SAMPLE_SUBJECTS}
        tools={SAMPLE_TOOLS}
        initial={
          editing
            ? {
                subject: SAMPLE_SUBJECTS[3]!,
                scope: { kind: 'tools', tools: ['pve_guest_status', 'pve_guest_start'] },
              }
            : undefined
        }
        preview={samplePreview}
        onSubmit={fakeOk}
      />
    </div>
  );
}
