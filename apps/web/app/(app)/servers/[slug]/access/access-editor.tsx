'use client';

import { Button } from '@heroui/react';
import { Plus } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { ActionResult } from '@/lib/actions/action';
import { ConfirmDialog } from '@/components/dialogs/confirm-dialog';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';
import { useWithCsrf } from '@/components/csrf';
import { GrantDrawer, type GrantSubmit } from '@/components/grants/grant-drawer';
import { toDraftScope, scopeText, type StoredScope } from '@/lib/ui/access';
import type { GrantDraft, GrantPreviewFn, GrantSubject, GrantTool } from '@/lib/ui/grants';
import { deleteGrantAction, previewGrantAction, saveGrantAction } from './actions';

/** A grant of this server as the client needs it (plain data, safe to serialise). */
export interface GrantRow {
  id: string;
  subject: GrantSubject;
  scope: StoredScope;
  /** `YYYY-MM-DD` (UTC) or `null`. */
  expiresOn: string | null;
}

interface EditorApi {
  openNew: () => void;
  edit: (grantId: string) => void;
  remove: (grantId: string) => void;
}

const EditorContext = createContext<EditorApi | null>(null);

function useEditor(): EditorApi {
  const api = useContext(EditorContext);
  if (!api) throw new Error('Grant actions must be rendered inside <AccessEditor>');
  return api;
}

type DrawerState =
  | { mode: 'closed' }
  | { mode: 'new'; subject: GrantSubject | null }
  | { mode: 'edit'; grant: GrantRow };

export interface AccessEditorProps {
  instanceId: string;
  serverSlug: string;
  serverName: string;
  subjects: GrantSubject[];
  tools: GrantTool[];
  /** A remote MCP server: only a whole-server grant works, and it has no tools to list. */
  passthrough?: boolean;
  grants: GrantRow[];
  /** The signed-in admin, for "Grant to myself". */
  self: GrantSubject | null;
  /** Open the drawer on first render (`?new=1`), optionally with the admin as subject. */
  startOpen: boolean;
  startWithSelf: boolean;
  children: ReactNode;
}

/**
 * Owns the add/edit drawer and the remove confirmation for one server's grants. The page renders
 * its (server-rendered) content as `children`; buttons inside reach the editor through context.
 */
export function AccessEditor({
  instanceId,
  serverSlug,
  serverName,
  subjects,
  tools,
  passthrough = false,
  grants,
  self,
  startOpen,
  startWithSelf,
  children,
}: AccessEditorProps) {
  const router = useRouter();
  const pathname = usePathname();
  const withCsrf = useWithCsrf();
  const { run, dialog } = useReauthRetry(
    'Granting write access or above needs a fresh confirmation of your password and code.',
  );

  const [drawer, setDrawer] = useState<DrawerState>(
    startOpen ? { mode: 'new', subject: startWithSelf ? self : null } : { mode: 'closed' },
  );
  const [urlHasDrawer, setUrlHasDrawer] = useState(startOpen);
  const [removing, setRemoving] = useState<GrantRow | null>(null);

  const closeDrawer = useCallback(() => {
    setDrawer({ mode: 'closed' });
    if (urlHasDrawer) {
      setUrlHasDrawer(false);
      router.replace(pathname);
    }
  }, [pathname, router, urlHasDrawer]);

  const api = useMemo<EditorApi>(
    () => ({
      openNew: () => setDrawer({ mode: 'new', subject: null }),
      edit: (grantId) => {
        const grant = grants.find((g) => g.id === grantId);
        if (grant) setDrawer({ mode: 'edit', grant });
      },
      remove: (grantId) => setRemoving(grants.find((g) => g.id === grantId) ?? null),
    }),
    [grants],
  );

  const preview = useCallback<GrantPreviewFn>(
    async ({ subject, scope }) => {
      if (!subject) throw new Error('no subject');
      const result = await previewGrantAction(withCsrf({ instanceId, subject, scope }));
      if (!result.ok) throw new Error(result.message);
      return result.data;
    },
    [instanceId, withCsrf],
  );

  async function save(submit: GrantSubmit): Promise<ActionResult<unknown>> {
    const replaceGrantId = drawer.mode === 'edit' ? drawer.grant.id : undefined;
    const result = await run(() =>
      saveGrantAction(
        withCsrf({
          instanceId,
          subject: submit.subject,
          scope: submit.scope,
          expiresOn: submit.expiresOn,
          ...(submit.confirmSlug !== undefined && { confirmSlug: submit.confirmSlug }),
          ...(replaceGrantId !== undefined && { replaceGrantId }),
        }),
      ),
    );
    // Also after a failure that may have written part of an edit.
    router.refresh();
    return result;
  }

  const initial: GrantDraft | undefined =
    drawer.mode === 'edit'
      ? {
          subject: drawer.grant.subject,
          // A grant below the whole server does nothing on such a server: editing makes it one.
          scope: passthrough ? { kind: 'full' } : toDraftScope(drawer.grant.scope),
          ...(passthrough && drawer.grant.scope.kind !== 'instance' && { converted: true }),
          expiresOn: drawer.grant.expiresOn,
        }
      : undefined;

  return (
    <EditorContext.Provider value={api}>
      {children}

      <GrantDrawer
        isOpen={drawer.mode !== 'closed'}
        onOpenChange={(open) => {
          if (!open) closeDrawer();
        }}
        // A new key per grant resets the form state when another grant is opened.
        key={drawer.mode === 'edit' ? drawer.grant.id : drawer.mode}
        serverSlug={serverSlug}
        serverName={serverName}
        subjects={subjects}
        tools={tools}
        passthrough={passthrough}
        {...(initial && { initial })}
        defaultSubject={drawer.mode === 'new' ? drawer.subject : null}
        selfUserId={self?.id}
        preview={preview}
        onSubmit={save}
      />

      <ConfirmDialog
        isOpen={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        variant="danger"
        title="Remove this grant?"
        description={
          removing ? (
            <>
              <strong>{removing.subject.label}</strong> loses{' '}
              <strong>{scopeText(removing.scope)}</strong> on {serverName}. Access they still have
              through other grants stays. Their tokens keep working for what remains.
            </>
          ) : null
        }
        confirmLabel="Remove grant"
        onConfirm={async () => {
          if (!removing) return;
          const result = await deleteGrantAction(withCsrf({ grantId: removing.id }));
          router.refresh();
          return result;
        }}
      />
      {dialog}
    </EditorContext.Provider>
  );
}

export function AddGrantButton() {
  const { openNew } = useEditor();
  return (
    <Button onPress={openNew}>
      <Plus className="size-4" aria-hidden />
      Add grant
    </Button>
  );
}

export function GrantRowActions({ grantId, label }: { grantId: string; label: string }) {
  const { edit, remove } = useEditor();
  return (
    <div className="flex justify-end gap-1">
      <Button
        size="sm"
        variant="tertiary"
        aria-label={`Edit grant: ${label}`}
        onPress={() => edit(grantId)}
      >
        Edit
      </Button>
      <Button
        size="sm"
        variant="danger-soft"
        aria-label={`Remove grant: ${label}`}
        onPress={() => remove(grantId)}
      >
        Remove
      </Button>
    </div>
  );
}
