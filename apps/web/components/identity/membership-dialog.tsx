'use client';

import { Alert, Button, ComboBox, Description, Input, Label, ListBox, Modal } from '@heroui/react';
import { Plus } from 'lucide-react';
import { useEffect, useState, type Key } from 'react';
import { addMemberAction, previewMembershipAction } from '@/app/(app)/groups/actions';
import { formatToolCounts, scopeDescription, type MembershipAccess } from '@/lib/ui/identity';
import { grantReachesPassthrough } from '@/lib/ui/passthrough';
import { useWithCsrf } from '../csrf';
import { RiskBadge } from '../ui/risk-badge';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';

export interface MembershipOption {
  id: string;
  label: string;
  detail?: string;
}

export type MembershipDialogProps =
  | {
      /** Add one of `options` (users) to this group. */
      groupId: string;
      userId?: never;
      options: MembershipOption[];
      groupName: string;
    }
  | {
      /** Add this user to one of `options` (groups). */
      userId: string;
      groupId?: never;
      options: MembershipOption[];
      username: string;
    };

type Preview =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; access: MembershipAccess };

/**
 * "Add member" on a group page and "Add to group" on a user page. Before confirming it shows what
 * the membership gives; write access or more needs a fresh confirmation of the admin's identity.
 */
export function MembershipDialog(props: MembershipDialogProps) {
  const withCsrf = useWithCsrf();
  const { run, dialog } = useReauthRetry(
    'This membership gives write access or more. Confirm your identity to continue.',
  );
  const addingUser = props.groupId !== undefined;
  const noun = addingUser ? 'user' : 'group';
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ groupId: string; preview: Preview } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const groupId = props.groupId ?? selected;
  const userId = props.userId ?? selected;

  useEffect(() => {
    if (!open || !groupId) return;
    let current = true;
    const finish = (preview: Preview) => current && setLoaded({ groupId, preview });
    previewMembershipAction(withCsrf({ groupId }))
      .then((result) =>
        finish(
          result.ok
            ? { state: 'ready', access: result.data }
            : { state: 'error', message: result.message },
        ),
      )
      .catch(() => finish({ state: 'error', message: 'Could not load the access.' }));
    return () => {
      current = false;
    };
  }, [open, groupId, withCsrf]);

  const preview: Preview =
    !open || !groupId
      ? { state: 'idle' }
      : loaded?.groupId === groupId
        ? loaded.preview
        : { state: 'loading' };

  function onOpenChange(next: boolean) {
    if (pending) return;
    setOpen(next);
    if (!next) {
      setSelected(null);
      setError(null);
    }
  }

  async function add() {
    if (!groupId || !userId) return;
    setPending(true);
    setError(null);
    try {
      const result = await run(() => addMemberAction(withCsrf({ groupId, userId })));
      if (!result.ok) {
        setError(result.message);
        return;
      }
      onOpenChange(false);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  }

  const title = addingUser ? 'Add member' : 'Add to group';
  const target = props.groupId !== undefined ? props.groupName : props.username;

  return (
    <>
      <Button size="sm" variant="secondary" onPress={() => setOpen(true)}>
        <Plus className="size-4" aria-hidden />
        {title}
      </Button>
      <Modal isOpen={open} onOpenChange={onOpenChange}>
        <Modal.Backdrop>
          <Modal.Container size="md">
            <Modal.Dialog aria-label={title}>
              <Modal.CloseTrigger />
              <Modal.Header>
                <Modal.Heading>{title}</Modal.Heading>
              </Modal.Header>
              <Modal.Body>
                <div className="space-y-4 p-0.5">
                  <ComboBox
                    selectedKey={selected}
                    onSelectionChange={(key: Key | null) => setSelected(key ? String(key) : null)}
                    menuTrigger="focus"
                    aria-label={`Choose a ${noun}`}
                  >
                    <Label>{addingUser ? `User for ${target}` : `Group for ${target}`}</Label>
                    <ComboBox.InputGroup>
                      <Input placeholder={`Search ${noun}s…`} />
                      <ComboBox.Trigger />
                    </ComboBox.InputGroup>
                    <ComboBox.Popover>
                      <ListBox renderEmptyState={() => `No ${noun}s to add`}>
                        {props.options.map((option) => (
                          <ListBox.Item key={option.id} id={option.id} textValue={option.label}>
                            <div className="flex min-w-0 flex-col">
                              <Label>{option.label}</Label>
                              {option.detail ? <Description>{option.detail}</Description> : null}
                            </div>
                            <ListBox.ItemIndicator />
                          </ListBox.Item>
                        ))}
                      </ListBox>
                    </ComboBox.Popover>
                  </ComboBox>

                  <MembershipPreview preview={preview} />

                  {error ? (
                    <p role="alert" className="text-sm text-danger">
                      {error}
                    </p>
                  ) : null}
                </div>
              </Modal.Body>
              <Modal.Footer>
                <Button variant="tertiary" onPress={() => onOpenChange(false)} isDisabled={pending}>
                  Cancel
                </Button>
                <Button
                  onPress={add}
                  isPending={pending}
                  isDisabled={!selected || preview.state !== 'ready'}
                >
                  {addingUser ? 'Add member' : 'Add to group'}
                </Button>
              </Modal.Footer>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
      {dialog}
    </>
  );
}

function MembershipPreview({ preview }: { preview: Preview }) {
  if (preview.state === 'idle') return null;
  if (preview.state === 'loading') {
    return <p className="text-sm text-muted">Checking what this membership gives…</p>;
  }
  if (preview.state === 'error') {
    return (
      <p role="alert" className="text-sm text-danger">
        {preview.message}
      </p>
    );
  }
  const { access } = preview;
  return (
    <div className="space-y-3" aria-live="polite">
      {access.needsReauth ? (
        <Alert status={access.maxRisk === 'destructive' ? 'danger' : 'warning'}>
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>This membership gives {access.maxRisk} access</Alert.Title>
            <Alert.Description>
              Members can change things on the servers below
              {access.maxRisk === 'destructive' ? ', including deleting them' : ''}. You will be
              asked to confirm your identity.
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {access.impacts.length === 0 ? (
        <p className="text-sm text-muted">
          The group has no grants yet, so membership gives no MCP access for now.
        </p>
      ) : (
        <div>
          <p className="mb-1.5 text-sm font-medium">The membership gives access to</p>
          <ul className="divide-y divide-separator rounded-lg border border-border text-sm">
            {access.impacts.map((impact) => (
              <li
                key={impact.grantId}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
              >
                <span className="font-medium">{impact.instanceName}</span>
                <code className="font-mono text-xs text-muted">{impact.instanceSlug}</code>
                <span className="text-muted">{scopeDescription(impact.scope)}</span>
                <span className="ml-auto flex items-center gap-2">
                  {impact.passthrough ? (
                    grantReachesPassthrough(impact.scope) ? (
                      <>
                        <RiskBadge risk="destructive" compact />
                        <span className="text-xs text-muted">full access, passed through</span>
                      </>
                    ) : (
                      <span className="text-xs text-warning">
                        no effect on a passed-through server
                      </span>
                    )
                  ) : (
                    <>
                      {(['read', 'write', 'destructive'] as const).map((risk) =>
                        impact.toolsByRisk[risk] > 0 ? (
                          <RiskBadge key={risk} risk={risk} compact />
                        ) : null,
                      )}
                      <span className="text-xs text-muted">
                        {formatToolCounts(impact.toolsByRisk)}
                      </span>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
