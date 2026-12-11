import { describe, expect, it } from 'vitest';
import {
  bufferToUuid,
  isUuid,
  newId,
  uuidSchema,
  uuidToBuffer,
  uuidv7,
  uuidv7Timestamp,
} from './ids.ts';

describe('ids', () => {
  it('generates RFC 9562 UUIDv7 values', () => {
    const id = uuidv7(1_700_000_000_123);
    expect(isUuid(id)).toBe(true);
    expect(id[14]).toBe('7');
    expect('89ab').toContain(id[19]);
    expect(uuidv7Timestamp(id)).toBe(1_700_000_000_123);
  });

  it('sorts by creation time', () => {
    const a = uuidv7(1000);
    const b = uuidv7(2000);
    expect(a < b).toBe(true);
  });

  it('round-trips through BINARY(16) buffers', () => {
    const id = newId();
    const buf = uuidToBuffer(id);
    expect(buf).toHaveLength(16);
    expect(bufferToUuid(buf)).toBe(id);
    expect(bufferToUuid(uuidToBuffer(id.toUpperCase()))).toBe(id);
  });

  it('rejects malformed input', () => {
    expect(() => uuidToBuffer('not-a-uuid')).toThrow(TypeError);
    expect(() => bufferToUuid(Buffer.alloc(15))).toThrow(TypeError);
    expect(uuidSchema.safeParse('0190B2C4-0000-7000-8000-000000000000').data).toBe(
      '0190b2c4-0000-7000-8000-000000000000',
    );
  });
});
