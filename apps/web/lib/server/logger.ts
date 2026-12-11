import type { Logger } from '@zorma/connector-sdk';

type LogFields = Record<string, unknown>;

/**
 * JSON lines on stdout/stderr, one object per event. Callers never pass secrets, tokens,
 * cookies or `Authorization` headers; error objects are reduced to their class name by callers.
 */
export function jsonLogger(base: LogFields = {}): Logger {
  const debug = process.env.LOG_LEVEL === 'debug';
  const write = (level: string, message: string, fields?: LogFields) => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg: message,
      ...base,
      ...fields,
    });
    (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(`${line}\n`);
  };
  return {
    debug: (m, f) => {
      if (debug) write('debug', m, f);
    },
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (fields) => jsonLogger({ ...base, ...fields }),
  };
}

/** Error class name and, for errors with one, their `code`; never the message (may hold secrets). */
export function errorFields(error: unknown): LogFields {
  if (!(error instanceof Error)) return { error: typeof error };
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? { error: error.name, code } : { error: error.name };
}
