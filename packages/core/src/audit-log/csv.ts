/** Characters that make a spreadsheet interpret a text cell as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * Encodes one CSV cell (RFC 4180). Text starting with `=`, `+`, `-`, `@` (or a tab/CR) is
 * prefixed with an apostrophe so spreadsheets show it as text instead of evaluating it.
 * Numbers, booleans and dates are written as plain values; `null`/`undefined` as empty.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text: string;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') {
    return String(value);
  } else if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  } else if (typeof value === 'string') {
    text = value;
  } else {
    text = JSON.stringify(value) ?? '';
  }
  if (FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csvRow(cells: readonly unknown[]): string {
  return `${cells.map(csvCell).join(',')}\r\n`;
}

/** Wraps a CSV text iterator as a byte stream, e.g. for a `Response` body. */
export function csvToStream(source: AsyncIterable<string>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}
