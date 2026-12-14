import { describe, expect, it } from 'vitest';
import { JsonDepthError, MAX_JSON_DEPTH, scanJson } from './json-scan.ts';
import { canonicalJson } from './redact.ts';

const ok = (text: string, duplicateKeys = false) =>
  expect(scanJson(text), text).toEqual({ ok: true, duplicateKeys });
const syntax = (text: string) =>
  expect(scanJson(text), text).toEqual({ ok: false, reason: 'syntax' });

describe('scanJson: validity (the grammar of JSON.parse)', () => {
  it('accepts scalars, containers and every kind of whitespace JSON allows', () => {
    for (const text of [
      'null',
      'true',
      'false',
      '0',
      '-0',
      '12',
      '-12.5e+3',
      '1E-2',
      '0.5',
      '""',
      '"a"',
      '[]',
      '{}',
      '[1,2,3]',
      '{"a":1}',
      '{"a":[{"b":null},[],{}],"c":"d"}',
      ' \t\r\n[ \t\r\n1 \t\r\n, \t\r\n2 \t\r\n] \t\r\n',
      '{ "a" : 1 , "b" : 2 }',
    ]) {
      ok(text);
    }
  });

  it('rejects what JSON.parse rejects', () => {
    for (const text of [
      '',
      ' ',
      '[',
      ']',
      '{',
      '}',
      '[1,]',
      '[,1]',
      '[1 2]',
      '{"a":1,}',
      '{,"a":1}',
      '{"a"}',
      '{"a":}',
      '{"a" 1}',
      '{a:1}',
      "{'a':1}",
      '{1:2}',
      '[1}',
      '{"a":1]',
      '01',
      '-',
      '+1',
      '1.',
      '.5',
      '1e',
      '1e+',
      '0x10',
      'NaN',
      'Infinity',
      'tru',
      'truee',
      'nul',
      'undefined',
      '[true false]',
      '1 2',
      '[] []',
      '{} x',
      '"a',
      '"a\nb"',
      '"a\tb"',
      '"\\x41"',
      '"\\u12"',
      '"\\u12g4"',
      '"\\',
      '/* c */ 1',
      '[1] // c',
      '\u00a01', // no-break space is not JSON whitespace
      '\ufeff{}', // a byte order mark is not JSON whitespace either
    ]) {
      syntax(text);
    }
  });

  it('accepts every escape and escaped or literal non-ASCII text', () => {
    ok('"\\"\\\\\\/\\b\\f\\n\\r\\t\\u0041\\uD83D\\uDE00\\ud83d"');
    ok('"ünï © 日本語 😀"');
    ok('{"\\u00e4":"ö"}');
  });

  it('agrees with JSON.parse on generated and mutated documents', () => {
    // Deterministic pseudo-random mutations of valid documents: whatever JSON.parse takes, the
    // scanner takes, and the other way round.
    let seed = 0x2545f491;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x1_0000_0000;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
    const atoms = [
      'null',
      'true',
      'false',
      '0',
      '-1',
      '12.5e3',
      '"x"',
      '"a\\nb"',
      '"\\u00e9"',
      '[]',
      '{}',
    ];
    const build = (depth: number): string => {
      if (depth <= 0 || next() < 0.3) return pick(atoms);
      const n = Math.floor(next() * 4);
      if (next() < 0.5) {
        return `[${Array.from({ length: n }, () => build(depth - 1)).join(',')}]`;
      }
      const keys = ['a', 'b', 'c', 'd'];
      return `{${Array.from({ length: n }, (_, i) => `"${keys[i]}":${build(depth - 1)}`).join(',')}}`;
    };
    const noise = [
      ' ',
      ',',
      ':',
      '"',
      '\\',
      '{',
      '}',
      '[',
      ']',
      '0',
      '-',
      'e',
      '.',
      'n',
      '\n',
      'é',
    ];
    let rejected = 0;
    for (let round = 0; round < 3000; round++) {
      let text = build(4);
      const edits = Math.floor(next() * 3);
      for (let k = 0; k < edits; k++) {
        const at = Math.floor(next() * (text.length + 1));
        text =
          next() < 0.5
            ? text.slice(0, at) + pick(noise) + text.slice(at)
            : text.slice(0, at) + text.slice(at + 1);
      }
      let parses = true;
      try {
        JSON.parse(text);
      } catch {
        parses = false;
      }
      if (!parses) rejected++;
      expect(scanJson(text).ok, JSON.stringify(text)).toBe(parses);
    }
    expect(rejected).toBeGreaterThan(300);
  });
});

describe('scanJson: duplicate keys', () => {
  it('finds a duplicate at the top level, in params and deep inside', () => {
    ok('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{},"method":"ping"}', true);
    ok('{"method":"tools/call","params":{"name":"a","name":"b"}}', true);
    ok('{"params":{"arguments":{"x":{"y":[{"z":1,"z":2}]}}}}', true);
    ok('{"a":1,"b":2,"a":3}', true);
    ok('{"a":1,"a":1}', true);
  });

  it('finds duplicates inside batches', () => {
    ok('[{"id":1},{"id":2,"id":3}]', true);
    ok('[[{"a":1,"a":2}]]', true);
  });

  it('compares decoded keys: escapes and literal characters are the same key', () => {
    ok('{"a":1,"\\u0061":2}', true);
    ok('{"method":1,"\\u006dethod":2}', true);
    ok('{"\\u006D":1,"\\u006d":2}', true);
    ok('{"a\\nb":1,"a\\u000ab":2}', true);
    ok('{"\\/":1,"/":2}', true);
    // A surrogate pair written as two escapes is the character written literally.
    ok('{"\\ud83d\\ude00":1,"😀":2}', true);
    ok('{"é":1,"\\u00e9":2}', true);
  });

  it('keeps different keys apart', () => {
    ok('{"a":1,"A":2,"b":3}');
    ok('{"ab":1,"a":2,"b":3}');
    ok('{"a b":1,"a\\u0020c":2}');
    ok('{"\\ud83d":1,"\\ude00":2}');
    ok('{"\\u00e9":1,"e\\u0301":2}');
    // Same key in different objects is not a duplicate.
    ok('{"a":{"a":{"a":1}},"b":[{"a":1},{"a":2}]}');
    ok('[{"a":1},{"a":1}]');
    ok('{"a":1,"b":{"a":2},"c":{"a":3}}');
    // Values are not keys.
    ok('{"a":"a","b":"a"}');
  });

  it('keeps a key that is only seen after a nested object with the same key', () => {
    ok('{"a":{"a":1},"a":2}', true);
    ok('{"x":{"a":1,"b":2},"a":3,"b":4,"a":5}', true);
  });

  it('treats __proto__ like any other key', () => {
    ok('{"__proto__":1,"b":2}');
    ok('{"__proto__":1,"__proto__":2}', true);
    ok('{"constructor":1,"toString":2}');
  });

  it('is not fooled by structural characters inside strings', () => {
    ok('{"a\\"":1,"a":2}');
    ok('{"{":1,"}":2,"[":3,"]":4,",":5,":":6}');
    ok('{"a":"\\"b\\":1,\\"a\\":2"}');
  });
});

describe('scanJson: depth', () => {
  const nestedArrays = (levels: number) => '['.repeat(levels) + ']'.repeat(levels);
  const nestedObjects = (levels: number) => '{"a":'.repeat(levels) + '1' + '}'.repeat(levels);

  it('accepts exactly the limit and refuses one level more', () => {
    ok(nestedArrays(MAX_JSON_DEPTH));
    ok(nestedObjects(MAX_JSON_DEPTH));
    expect(scanJson(nestedArrays(MAX_JSON_DEPTH + 1))).toEqual({ ok: false, reason: 'too_deep' });
    expect(scanJson(nestedObjects(MAX_JSON_DEPTH + 1))).toEqual({ ok: false, reason: 'too_deep' });
  });

  it('counts mixed arrays and objects together', () => {
    const level = (i: number): [string, string] => (i % 2 === 0 ? ['[', ']'] : ['{"k":', '}']);
    const build = (levels: number) => {
      let open = '';
      let close = '';
      for (let i = 0; i < levels; i++) {
        open += level(i)[0];
        close = level(i)[1] + close;
      }
      return `${open}0${close}`;
    };
    ok(build(MAX_JSON_DEPTH));
    expect(scanJson(build(MAX_JSON_DEPTH + 1))).toEqual({ ok: false, reason: 'too_deep' });
  });

  it('honours another limit and does not count siblings or scalars', () => {
    expect(scanJson('[[[]]]', { maxDepth: 2 })).toEqual({ ok: false, reason: 'too_deep' });
    expect(scanJson('[[[]]]', { maxDepth: 3 })).toEqual({ ok: true, duplicateKeys: false });
    ok(`[${'[],'.repeat(10_000)}[]]`);
    ok(`[${'1,'.repeat(100_000)}1]`);
  });

  it('does not overflow the stack on a body nested hundreds of thousands of levels deep', () => {
    // ~1 MiB of `[`: found as too deep after MAX_JSON_DEPTH + 1 levels, without recursion.
    expect(scanJson('['.repeat(1_000_000))).toEqual({ ok: false, reason: 'too_deep' });
    expect(scanJson('{"a":'.repeat(200_000))).toEqual({ ok: false, reason: 'too_deep' });
  });

  it('reports too_deep before a later syntax error it has not read yet', () => {
    expect(scanJson(`${'['.repeat(MAX_JSON_DEPTH + 1)}}`)).toEqual({
      ok: false,
      reason: 'too_deep',
    });
  });
});

describe('scanJson: cost', () => {
  it('handles a large body of many keys, strings and numbers in linear time', () => {
    const members = Array.from({ length: 50_000 }, (_, i) => `"key${i}":"v\\u00e9${i}"`);
    const text = `{${members.join(',')},"n":[${Array.from({ length: 50_000 }, (_, i) => i * 1.5).join(',')}]}`;
    const started = performance.now();
    expect(scanJson(text)).toEqual({ ok: true, duplicateKeys: false });
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('does not backtrack on long runs of escapes, digits or whitespace', () => {
    const started = performance.now();
    ok(`"${'\\\\'.repeat(200_000)}"`);
    ok(`${'1'.repeat(200_000)}`);
    ok(`[${' '.repeat(200_000)}1${' '.repeat(200_000)}]`);
    syntax(`"${'\\'.repeat(200_001)}"`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('canonicalJson depth', () => {
  it('throws a typed error for values nested deeper than the limit instead of overflowing', () => {
    let value: unknown = 1;
    for (let i = 0; i < 200_000; i++) value = { a: value };
    expect(() => canonicalJson(value)).toThrow(JsonDepthError);
    let array: unknown = 1;
    for (let i = 0; i < 200_000; i++) array = [array];
    expect(() => canonicalJson(array)).toThrow(JsonDepthError);
  });

  it('accepts exactly the limit', () => {
    let value: unknown = 1;
    for (let i = 0; i < MAX_JSON_DEPTH; i++) value = { a: value };
    expect(canonicalJson(value)).toBe(
      '{"a":'.repeat(MAX_JSON_DEPTH) + '1' + '}'.repeat(MAX_JSON_DEPTH),
    );
    expect(() => canonicalJson({ a: value })).toThrow(JsonDepthError);
    expect(canonicalJson({ a: value }, MAX_JSON_DEPTH + 1)).toContain('"a"');
  });

  it('keeps a __proto__ key in the hash input', () => {
    const parsed = JSON.parse('{"__proto__":{"x":1},"b":2}') as unknown;
    expect(canonicalJson(parsed)).toBe('{"__proto__":{"x":1},"b":2}');
  });
});
