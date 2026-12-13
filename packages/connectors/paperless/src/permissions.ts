import type { ProbeCapability } from '@zorma/connector-sdk';

/**
 * Maps the token user's global permissions (`permissions` of `GET /api/ui_settings/`, Django
 * codenames such as `view_document`) to the tool catalogue. Paperless-ngx additionally restricts
 * every object to its owner and to the users and groups it is shared with; that is not visible
 * here, so "allowed" means "allowed on at least the objects the user can see".
 */

export interface Need {
  /** Any of these permissions satisfies the need. */
  anyOf: string[];
  /**
   * Set when only some uses of the tool need it (named here, e.g. the `kind` argument): lacking it
   * makes the tool `partial`, not `denied`.
   */
  onlyFor?: string;
}

const has = (...anyOf: string[]): Need => ({ anyOf });
const only = (onlyFor: string, ...anyOf: string[]): Need => ({ anyOf, onlyFor });

const VIEW_LABELS = [
  'view_tag',
  'view_correspondent',
  'view_documenttype',
  'view_storagepath',
  'view_customfield',
];

/** All needs must be met. An empty list means "any valid token". */
export function toolRequirements(): Record<string, Need[]> {
  const viewDoc = has('view_document');
  const changeDoc = has('change_document');
  return {
    paperless_document_search: [viewDoc],
    paperless_document_get: [viewDoc],
    paperless_document_suggestions: [viewDoc],
    paperless_metadata_list: [
      has(...VIEW_LABELS),
      only('tags', 'view_tag'),
      only('correspondents', 'view_correspondent'),
      only('document_types', 'view_documenttype'),
      only('storage_paths', 'view_storagepath'),
      only('custom_fields', 'view_customfield'),
    ],
    paperless_statistics: [],
    paperless_task_list: [has('view_paperlesstask')],
    paperless_document_update: [viewDoc, changeDoc],
    paperless_document_note_add: [viewDoc, changeDoc, has('add_note')],
    paperless_document_upload: [has('add_document')],
    paperless_documents_bulk_update: [viewDoc, changeDoc],
    paperless_metadata_create: [
      has('add_tag', 'add_correspondent', 'add_documenttype', 'add_storagepath'),
      only('tags', 'add_tag'),
      only('correspondents', 'add_correspondent'),
      only('document_types', 'add_documenttype'),
      only('storage_paths', 'add_storagepath'),
    ],
    paperless_document_delete: [viewDoc, has('delete_document')],
    paperless_metadata_delete: [
      has(...VIEW_LABELS.slice(0, 4)),
      has('delete_tag', 'delete_correspondent', 'delete_documenttype', 'delete_storagepath'),
      only('tags', 'view_tag', 'delete_tag'),
      only('correspondents', 'view_correspondent', 'delete_correspondent'),
      only('document_types', 'view_documenttype', 'delete_documenttype'),
      only('storage_paths', 'view_storagepath', 'delete_storagepath'),
    ],
  };
}

/** Normalises `documents.view_document` and `view_document` to the codename. */
export function permissionSet(list: readonly unknown[] | undefined): Set<string> {
  return new Set(
    (list ?? [])
      .filter((p): p is string => typeof p === 'string')
      .map((p) => p.slice(p.lastIndexOf('.') + 1)),
  );
}

export interface Evaluation {
  met: boolean;
  missing: string[];
}

export function evaluateNeed(held: ReadonlySet<string>, need: Need): Evaluation {
  const met = need.anyOf.some((p) => held.has(p));
  return { met, missing: met ? [] : need.anyOf };
}

export function capabilityMatrix(
  held: ReadonlySet<string>,
  superuser: boolean,
  toolNames: readonly string[],
): ProbeCapability[] {
  const reqs = toolRequirements();
  return toolNames.map((tool) => {
    if (superuser) return { tool, status: 'allowed' };
    const needs = reqs[tool] ?? [];
    const hard = needs.filter((n) => !n.onlyFor).map((n) => evaluateNeed(held, n));
    const soft = needs.filter((n) => n.onlyFor).map((n) => evaluateNeed(held, n));
    const missingHard = hard.flatMap((e) => e.missing);
    if (hard.some((e) => !e.met)) return { tool, status: 'denied', missing: missingHard };
    const missingSoft = soft.filter((e) => !e.met).flatMap((e) => e.missing);
    if (missingSoft.length > 0) return { tool, status: 'partial', missing: missingSoft };
    return { tool, status: 'allowed' };
  });
}
