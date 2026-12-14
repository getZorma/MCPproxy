/**
 * Strict inspection of JSON request bodies, on the raw text, before anything is parsed or
 * forwarded.
 *
 * The passthrough path forwards the body byte for byte but looks at it through `JSON.parse` (to
 * find the `tools/call` messages it has to audit and count). Two readers that disagree about the
 * same bytes are a way to hide a call from the audit log: `JSON.parse` keeps the *last* of two
 * equal keys, an upstream parser may keep the first. The scanner finds such bodies, and bodies
 * nested so deeply that later recursion (hashing, redaction, a downstream parser) could overflow
 * the stack.
 *
 * It is iterative (an explicit stack, no recursion), linear in the input and uses no regular
 * expressions. It accepts exactly what `JSON.parse` accepts (RFC 8259: no comments, no trailing
 * commas, no leading zeros, only the four JSON whitespace characters), so a body it passes
 * parses, and a body it refuses with `syntax` would not have parsed.
 */

/** Deepest nesting of arrays and objects accepted in a request body (and hashed for the audit log). */
export const MAX_JSON_DEPTH = 64;

/** Thrown by `canonicalJson` for a value nested deeper than the limit instead of overflowing the stack. */
export class JsonDepthError extends Error {
  constructor(maxDepth: number = MAX_JSON_DEPTH) {
    super(`JSON is nested deeper than ${maxDepth} levels`);
    this.name = 'JsonDepthError';
  }
}

export type JsonScanResult =
  /** Valid JSON within the depth limit; `duplicateKeys`: some object has the same (decoded) key twice. */
  { ok: true; duplicateKeys: boolean } | { ok: false; reason: 'syntax' | 'too_deep' };

type Expect =
  'value' | 'valueOrArrayEnd' | 'keyOrObjectEnd' | 'key' | 'colon' | 'commaOrEnd' | 'end';

const isHex = (c: number): boolean =>
  (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;

/**
 * Index after the closing quote of the string whose first character is at `from` (the opening
 * quote is already consumed); -1 for an unterminated string, a raw control character or an
 * invalid escape.
 */
function skipString(text: string, from: number): number {
  const n = text.length;
  let i = from;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 0x22) return i + 1;
    if (c < 0x20) return -1;
    if (c !== 0x5c) {
      i++;
      continue;
    }
    i++;
    switch (text.charCodeAt(i)) {
      case 0x22: // "
      case 0x5c: // \
      case 0x2f: // /
      case 0x62: // b
      case 0x66: // f
      case 0x6e: // n
      case 0x72: // r
      case 0x74: // t
        i++;
        break;
      case 0x75: // u
        for (let k = 1; k <= 4; k++) if (!isHex(text.charCodeAt(i + k))) return -1;
        i += 5;
        break;
      default:
        return -1;
    }
  }
  return -1;
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

/**
 * The value of an already validated string whose content is `text[from, end)` (`end` is the
 * index of the closing quote): escapes resolved, so a key and its
 * spelling with a `\u` escape are the same key.
 * Surrogate pairs written as two escapes and the same character written literally are equal.
 */
function decodeString(text: string, from: number, end: number): string {
  let backslash = text.indexOf('\\', from);
  if (backslash === -1 || backslash >= end) return text.slice(from, end);
  let out = '';
  let i = from;
  while (backslash !== -1 && backslash < end) {
    out += text.slice(i, backslash);
    const e = text[backslash + 1]!;
    if (e === 'u') {
      out += String.fromCharCode(Number.parseInt(text.slice(backslash + 2, backslash + 6), 16));
      i = backslash + 6;
    } else {
      out += SIMPLE_ESCAPES[e]!;
      i = backslash + 2;
    }
    backslash = text.indexOf('\\', i);
  }
  return out + text.slice(i, end);
}

/** Index after the number starting at `from`; -1 if it is not a JSON number. */
function skipNumber(text: string, from: number): number {
  let i = from;
  if (text.charCodeAt(i) === 0x2d) i++;
  const first = text.charCodeAt(i);
  if (first === 0x30) {
    i++;
  } else if (first >= 0x31 && first <= 0x39) {
    i++;
    while (isDigit(text.charCodeAt(i))) i++;
  } else {
    return -1;
  }
  if (text.charCodeAt(i) === 0x2e) {
    i++;
    if (!isDigit(text.charCodeAt(i))) return -1;
    while (isDigit(text.charCodeAt(i))) i++;
  }
  const exp = text.charCodeAt(i);
  if (exp === 0x65 || exp === 0x45) {
    i++;
    const sign = text.charCodeAt(i);
    if (sign === 0x2b || sign === 0x2d) i++;
    if (!isDigit(text.charCodeAt(i))) return -1;
    while (isDigit(text.charCodeAt(i))) i++;
  }
  return i;
}

/**
 * Validates `text` as one JSON document and reports duplicate object keys. `maxDepth` bounds the
 * nesting of arrays and objects (`[[]]` is two levels); a deeper document is `too_deep`, found as
 * soon as the level is reached. Scalars at the top level are valid, like for `JSON.parse`.
 */
export function scanJson(text: string, options: { maxDepth?: number } = {}): JsonScanResult {
  const maxDepth = options.maxDepth ?? MAX_JSON_DEPTH;
  const n = text.length;
  /** One entry per open container: the keys seen so far for an object, `null` for an array. */
  const stack: (Set<string> | null)[] = [];
  let duplicateKeys = false;
  // Assigned in closures too, which the compiler's flow analysis does not follow.
  let expect = 'value' as Expect;
  let i = 0;

  const afterValue = () => {
    expect = stack.length === 0 ? 'end' : 'commaOrEnd';
  };

  /** Reads the key at `i` (the opening quote) into the innermost object; false if malformed. */
  const readKey = (): boolean => {
    const end = skipString(text, i + 1);
    if (end === -1) return false;
    const key = decodeString(text, i + 1, end - 1);
    const keys = stack[stack.length - 1]!;
    if (keys.has(key)) duplicateKeys = true;
    else keys.add(key);
    i = end;
    expect = 'colon';
    return true;
  };

  for (;;) {
    // Whitespace: exactly the four characters JSON allows (so no BOM, no no-break space).
    while (i < n) {
      const w = text.charCodeAt(i);
      if (w === 0x20 || w === 0x0a || w === 0x0d || w === 0x09) i++;
      else break;
    }
    if (i >= n) break;
    const c = text.charCodeAt(i);

    switch (expect) {
      case 'value':
      case 'valueOrArrayEnd': {
        if (expect === 'valueOrArrayEnd' && c === 0x5d) {
          stack.pop();
          i++;
          afterValue();
          break;
        }
        if (c === 0x7b || c === 0x5b) {
          if (stack.length >= maxDepth) return { ok: false, reason: 'too_deep' };
          i++;
          if (c === 0x7b) {
            stack.push(new Set());
            expect = 'keyOrObjectEnd';
          } else {
            stack.push(null);
            expect = 'valueOrArrayEnd';
          }
        } else if (c === 0x22) {
          const end = skipString(text, i + 1);
          if (end === -1) return { ok: false, reason: 'syntax' };
          i = end;
          afterValue();
        } else if (c === 0x2d || isDigit(c)) {
          const end = skipNumber(text, i);
          if (end === -1) return { ok: false, reason: 'syntax' };
          i = end;
          afterValue();
        } else if (c === 0x74 && text.startsWith('true', i)) {
          i += 4;
          afterValue();
        } else if (c === 0x66 && text.startsWith('false', i)) {
          i += 5;
          afterValue();
        } else if (c === 0x6e && text.startsWith('null', i)) {
          i += 4;
          afterValue();
        } else {
          return { ok: false, reason: 'syntax' };
        }
        break;
      }
      case 'keyOrObjectEnd':
        if (c === 0x7d) {
          stack.pop();
          i++;
          afterValue();
        } else if (c !== 0x22 || !readKey()) {
          return { ok: false, reason: 'syntax' };
        }
        break;
      case 'key':
        if (c !== 0x22 || !readKey()) return { ok: false, reason: 'syntax' };
        break;
      case 'colon':
        if (c !== 0x3a) return { ok: false, reason: 'syntax' };
        i++;
        expect = 'value';
        break;
      case 'commaOrEnd': {
        const inObject = stack[stack.length - 1] !== null;
        if (c === 0x2c) {
          i++;
          expect = inObject ? 'key' : 'value';
        } else if ((c === 0x7d && inObject) || (c === 0x5d && !inObject)) {
          stack.pop();
          i++;
          afterValue();
        } else {
          return { ok: false, reason: 'syntax' };
        }
        break;
      }
      case 'end':
        return { ok: false, reason: 'syntax' };
    }
  }
  return expect === 'end' ? { ok: true, duplicateKeys } : { ok: false, reason: 'syntax' };
}
