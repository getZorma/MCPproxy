import type { ProbeCapability } from '@zorma/connector-sdk';

/**
 * What each tool of the catalogue needs from the mailbox, and the resulting capability matrix
 * shown after a connection test. The catalogue itself lives in `index.ts`; tool names are passed
 * in, unknown names count as allowed.
 */

export type Requirement =
  /** A working IMAP login (every tool). */
  | 'imap'
  /** A configured, working SMTP submission server. */
  | 'smtp'
  /** A Drafts folder (configured or detected). */
  | 'drafts_folder'
  /** UIDPLUS, so UID EXPUNGE removes only the given messages; without it the tool is partial. */
  | 'uidplus'
  /** MOVE or UIDPLUS; without both a move falls back to COPY + plain EXPUNGE (partial). */
  | 'move_or_uidplus';

export interface CapabilityState {
  imap: boolean;
  smtp: boolean;
  draftsFolder: boolean;
  uidplus: boolean;
  move: boolean;
}

/** Requirements per tool name. */
export function toolRequirements(): Record<string, Requirement[]> {
  return {
    email_folder_list: ['imap'],
    email_message_list: ['imap'],
    email_message_get: ['imap'],
    email_attachment_get: ['imap'],
    email_thread_get: ['imap'],
    email_message_mark: ['imap'],
    email_message_move: ['imap', 'move_or_uidplus'],
    email_message_copy: ['imap'],
    email_folder_create: ['imap'],
    email_draft_save: ['imap', 'drafts_folder'],
    email_message_send: ['imap', 'smtp'],
    email_message_reply: ['imap', 'smtp'],
    email_message_forward: ['imap', 'smtp'],
    email_message_delete: ['imap', 'uidplus'],
    email_folder_delete: ['imap'],
  };
}

const PARTIAL: Partial<Record<Requirement, string>> = {
  uidplus:
    'The IMAP server lacks UIDPLUS: deleting is refused in folders that hold other messages already marked as deleted.',
  move_or_uidplus:
    'The IMAP server lacks MOVE and UIDPLUS: moving is refused in folders that hold other messages already marked as deleted.',
};

const DENIED: Partial<Record<Requirement, string>> = {
  imap: 'IMAP login failed',
  smtp: 'SMTP server is not configured or not working',
  drafts_folder: 'No Drafts folder was found; set "Drafts folder" in the instance settings',
};

function met(req: Requirement, state: CapabilityState): boolean {
  switch (req) {
    case 'imap':
      return state.imap;
    case 'smtp':
      return state.smtp;
    case 'drafts_folder':
      return state.draftsFolder;
    case 'uidplus':
      return state.uidplus;
    case 'move_or_uidplus':
      return state.move || state.uidplus;
  }
}

/** One entry per tool: `allowed`, `partial` (works with a restriction) or `denied`. */
export function capabilityMatrix(state: CapabilityState, toolNames: string[]): ProbeCapability[] {
  const reqs = toolRequirements();
  return toolNames.map((tool) => {
    const needs = reqs[tool] ?? [];
    const denied = needs.filter((r) => !met(r, state) && DENIED[r]).map((r) => DENIED[r]!);
    if (denied.length) return { tool, status: 'denied', missing: denied };
    const partial = needs.filter((r) => !met(r, state) && PARTIAL[r]).map((r) => PARTIAL[r]!);
    if (partial.length) return { tool, status: 'partial', missing: partial };
    return { tool, status: 'allowed' };
  });
}
