import { describe, expect, it } from 'vitest';
import { csvCell, csvRow, csvToStream } from './csv.ts';

describe('csv', () => {
  it('quotes cells with commas, quotes and line breaks', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('l1\nl2')).toBe('"l1\nl2"');
    expect(csvCell('plain')).toBe('plain');
  });

  it.each(['=1+1', '+1', '-2', '@SUM(A1)', '\tx', '\rx'])('neutralises formula cell %j', (cell) => {
    expect(csvCell(cell).replace(/^"|"$/g, '')).toBe(`'${cell}`);
  });

  it('writes numbers, dates and nulls as plain values', () => {
    expect(csvRow([-5, 0, null, undefined, true, new Date('2025-01-02T03:04:05.678Z')])).toBe(
      '-5,0,,,true,2025-01-02T03:04:05.678Z\r\n',
    );
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
  });

  it('streams text chunks as bytes', async () => {
    async function* chunks() {
      yield 'a,b\r\n';
      yield 'é,2\r\n';
    }
    const text = await new Response(csvToStream(chunks())).text();
    expect(text).toBe('a,b\r\né,2\r\n');
  });
});
