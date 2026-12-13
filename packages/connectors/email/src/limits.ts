/**
 * Every size, count and time limit of the e-mail connector in one place. Tools and the client
 * import from here; the numbers are part of the documented behaviour (docs/email.md).
 */

const KIB = 1024;
const MIB = 1024 * KIB;

// --- Tool results -------------------------------------------------------------------------

/** Approximate size limit of one tool result (characters of the JSON text). */
export const RESULT_BUDGET = 25_000;

/** Message and folder lists: items per page. */
export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 50;

/** Body text of one message returned per call (characters); longer bodies are paged by offset. */
export const DEFAULT_BODY_CHARS = 12_000;
export const MAX_BODY_CHARS = 20_000;

/** Length caps for sender-controlled header values in results (characters). */
export const MAX_SUBJECT_RESULT_CHARS = 300;
export const MAX_ADDRESS_RESULT_CHARS = 200;
/** Addresses listed per header (to, cc, …) in results; the rest is counted, not listed. */
export const MAX_ADDRESSES_PER_FIELD = 20;
/** Attachments described per message. */
export const MAX_ATTACHMENTS_LISTED = 50;
/** Messages returned by the thread tool. */
export const MAX_THREAD_MESSAGES = 50;
/** Message-IDs taken from References when looking a thread up. */
export const MAX_THREAD_REFERENCES = 20;

// --- Reading -------------------------------------------------------------------------------

/** Largest message that is downloaded and parsed (read, attachment, reply, forward). */
export const MAX_MESSAGE_BYTES = 25 * MIB;
/** Attachment content returned per call. */
export const MAX_ATTACHMENT_TEXT_CHARS = 20_000;
export const MAX_ATTACHMENT_BASE64_BYTES = 48 * KIB;
/** Images up to this size are returned as an MCP image block. */
export const MAX_ATTACHMENT_IMAGE_BYTES = 1 * MIB;

/** Search strings (from, to, subject, text) in characters. */
export const MAX_SEARCH_TEXT_CHARS = 200;
/** UIDs a search may return before the tool asks for a narrower query. */
export const MAX_SEARCH_RESULTS = 100_000;

// --- Changing ------------------------------------------------------------------------------

/** Messages one call of mark, move or copy may touch. */
export const MAX_UIDS_PER_CALL = 100;
/** Messages one call of the delete tool may remove. */
export const MAX_DELETE_UIDS_PER_CALL = 50;
/** Folder path length (characters). */
export const MAX_FOLDER_PATH_CHARS = 255;

// --- Composing and sending -----------------------------------------------------------------

/** Recipients of one message across to, cc and bcc. */
export const MAX_RECIPIENTS = 20;
export const MAX_SUBJECT_CHARS = 500;
/** Body text supplied by the caller (characters). */
export const MAX_COMPOSE_BODY_CHARS = 100_000;
/** Quoted original text added to a reply or forward (characters). */
export const MAX_QUOTE_CHARS = 20_000;
/** Attachments supplied by the caller: count and total decoded size. The gateway caps a request at 1 MiB. */
export const MAX_COMPOSE_ATTACHMENTS = 10;
export const MAX_COMPOSE_ATTACHMENT_BYTES = 512 * KIB;
export const MAX_ATTACHMENT_FILENAME_CHARS = 200;
/** Original attachments one forward may carry: the preview lists every one of them in full. */
export const MAX_FORWARD_ATTACHMENTS = 50;
/** Largest message the connector submits or stores, including forwarded attachments. */
export const MAX_OUTGOING_MESSAGE_BYTES = 25 * MIB;
/** Body excerpt shown in a send preview (characters). */
export const PREVIEW_BODY_CHARS = 2_000;

// --- Connections ---------------------------------------------------------------------------

/** TCP + TLS handshake. */
export const CONNECT_TIMEOUT_MS = 10_000;
/** Server greeting after connecting. */
export const GREETING_TIMEOUT_MS = 10_000;
/** One IMAP operation (search, fetch, store, …) or one SMTP dialogue. */
export const OPERATION_TIMEOUT_MS = 30_000;
/** Submitting one message over SMTP, including the data transfer. */
export const SEND_TIMEOUT_MS = 45_000;
/** An idle IMAP connection is closed after this long. */
export const IMAP_IDLE_CLOSE_MS = 30_000;
/**
 * Shortest pause between two automatic health checks of one instance. Each test signs in to IMAP
 * and SMTP; mail servers throttle or block clients that do so every minute.
 */
export const HEALTH_CHECK_INTERVAL_MS = 15 * 60_000;
/** Bounds for what the IMAP client buffers from the server. */
export const IMAP_MAX_LITERAL_BYTES = MAX_MESSAGE_BYTES + 1 * MIB;
export const IMAP_MAX_LINE_BYTES = 1 * MIB;
