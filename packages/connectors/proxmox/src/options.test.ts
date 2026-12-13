import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CPU_TYPE_RE,
  lxcFeatureNotes,
  lxcFeaturesSchema,
  MACHINE_RE,
  mergeLxcFeatures,
  mergeQemuAgent,
  parseLxcFeatures,
  qemuAgentEnabled,
  QEMU_HOTPLUG,
  QEMU_OSTYPES,
  sameHotplug,
  serializeHotplug,
  serializeLxcFeatures,
  startupSchema,
} from './options.ts';
import type { LxcFeaturesInput, QemuHotplug } from './options.ts';

const startupOk = (v: unknown) => startupSchema.safeParse(v).success;
const featuresOk = (v: unknown) => lxcFeaturesSchema.safeParse(v).success;

describe('startupSchema', () => {
  it.each([
    'order=1',
    'up=30',
    'down=60',
    'order=0',
    'order=999999',
    'order=000001',
    'order=1,up=30',
    'up=30,order=1',
    'order=1,up=30,down=60',
    'down=60,up=30,order=1',
    'up=30,down=60,order=1',
    'down=1,order=2,up=3',
  ])('accepts %s', (v) => {
    expect(startupOk(v)).toBe(true);
  });

  it('returns the value unchanged', () => {
    expect(startupSchema.parse('up=30,order=1')).toBe('up=30,order=1');
  });

  it.each([
    ['empty string', ''],
    ['bare number', '1'],
    ['bare numbers', '1,2,3'],
    ['unknown key', 'onboot=1'],
    ['unknown key next to a valid one', 'order=1,onboot=1'],
    ['uppercase key', 'ORDER=1'],
    ['duplicate order', 'order=1,order=2'],
    ['duplicate with the same value', 'up=3,up=3'],
    ['duplicate among three', 'order=1,up=2,order=3'],
    ['negative number', 'order=-1'],
    ['decimal number', 'order=1.5'],
    ['plus sign', 'order=+1'],
    ['empty number', 'order='],
    ['no value', 'order'],
    ['non-digits', 'order=abc'],
    ['hex', 'order=0x10'],
    ['seven digits', 'order=1234567'],
    ['very long number', `up=${'9'.repeat(40)}`],
    ['space after comma', 'order=1, up=30'],
    ['space before comma', 'order=1 ,up=30'],
    ['leading space', ' order=1'],
    ['trailing space', 'order=1 '],
    ['space around =', 'order = 1'],
    ['leading comma', ',order=1'],
    ['trailing comma', 'order=1,'],
    ['double comma', 'order=1,,up=2'],
    ['only a comma', ','],
    ['four parts', 'order=1,up=2,down=3,order=4'],
    ['four parts (distinct unknown)', 'order=1,up=2,down=3,x=4'],
    ['semicolon injection', 'order=1,up=30;rm'],
    ['semicolon separator', 'order=1;up=30'],
    ['newline injection', 'order=1\nonboot=1'],
    ['trailing newline', 'order=1\n'],
    ['carriage return', 'order=1\r'],
    ['tab', 'order=1,\tup=30'],
    ['NUL byte', 'order=1\0'],
    ['unicode digits', 'order=١'],
    ['non-string number', 1],
    ['non-string null', null],
    ['non-string object', { order: 1 }],
  ])('rejects %s', (_name, v) => {
    expect(startupOk(v)).toBe(false);
  });

  it('has a description', () => {
    expect(startupSchema.description).toMatch(/order/);
  });
});

describe('lxcFeaturesSchema', () => {
  it.each([[{}], [{ nesting: true }], [{ nesting: false }]])('accepts %j', (v) => {
    expect(featuresOk(v)).toBe(true);
  });

  it.each([
    ['keyctl', { keyctl: true }],
    ['fuse', { fuse: false }],
    ['mknod', { mknod: true }],
    ['mount', { mount: ['nfs'] }],
    ['empty mount list', { mount: [] }],
    ['mount as string', { mount: 'nfs' }],
    ['nesting together with keyctl', { nesting: true, keyctl: true }],
    [
      'nesting together with every removed flag',
      {
        nesting: true,
        keyctl: true,
        fuse: true,
        mknod: true,
        mount: ['nfs', 'cifs'],
      },
    ],
    ['unknown key force_rw_sys', { force_rw_sys: true }],
    ['unknown key unprivileged', { unprivileged: true }],
    ['unknown key next to a valid one', { nesting: true, foo: 1 }],
  ])('rejects %s as an unknown key', (_name, v) => {
    const result = lxcFeaturesSchema.safeParse(v);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.code === 'unrecognized_keys')).toBe(true);
    }
  });

  it.each([
    ['string flag', { nesting: 'true' }],
    ['numeric flag', { nesting: 1 }],
    ['null flag', { nesting: null }],
    ['non-object', 'nesting=1'],
    ['null', null],
  ])('rejects %s', (_name, v) => {
    expect(featuresOk(v)).toBe(false);
  });

  it('describes the schema and its only property, nesting', () => {
    const json = z.toJSONSchema(lxcFeaturesSchema, { io: 'input' }) as {
      description?: string;
      additionalProperties?: unknown;
      properties: Record<string, { description?: string }>;
    };
    expect(json.description).toBeTruthy();
    expect(Object.keys(json.properties)).toEqual(['nesting']);
    expect(json.properties.nesting!.description).toBeTruthy();
    expect(json.additionalProperties).toBe(false);
  });
});

describe('parseLxcFeatures', () => {
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty string', ''],
    ['whitespace', '  \t '],
    ['only commas', ',, ,'],
    ['number', 1],
    ['boolean', true],
    ['array', ['nesting=1']],
    ['object', { nesting: 1 }],
    ['only an equals sign', '='],
    ['empty key', '=1'],
  ])('gives [] for %s', (_name, v) => {
    expect(parseLxcFeatures(v)).toEqual([]);
  });

  it('parses entries in order', () => {
    expect(parseLxcFeatures('nesting=1,keyctl=1,mount=nfs;cifs')).toEqual([
      { key: 'nesting', value: '1' },
      { key: 'keyctl', value: '1' },
      { key: 'mount', value: 'nfs;cifs' },
    ]);
  });

  it('trims whitespace around entries, keys and values', () => {
    expect(parseLxcFeatures('  nesting = 1 ,\tkeyctl=1  ')).toEqual([
      { key: 'nesting', value: '1' },
      { key: 'keyctl', value: '1' },
    ]);
  });

  it('keeps =0 values and unknown keys as they are', () => {
    expect(parseLxcFeatures('nesting=0,force_rw_sys=1,foo=bar')).toEqual([
      { key: 'nesting', value: '0' },
      { key: 'force_rw_sys', value: '1' },
      { key: 'foo', value: 'bar' },
    ]);
  });

  it('gives undefined as the value of an entry without =', () => {
    expect(parseLxcFeatures('nesting,keyctl=1')).toEqual([
      { key: 'nesting', value: undefined },
      { key: 'keyctl', value: '1' },
    ]);
  });

  it('splits only at the first =', () => {
    expect(parseLxcFeatures('a=b=c')).toEqual([{ key: 'a', value: 'b=c' }]);
  });

  it('keeps an empty value after =', () => {
    expect(parseLxcFeatures('nesting=')).toEqual([{ key: 'nesting', value: '' }]);
  });

  it('keeps the first position and the last value of a repeated key', () => {
    expect(parseLxcFeatures('nesting=1,keyctl=1,nesting=0')).toEqual([
      { key: 'nesting', value: '0' },
      { key: 'keyctl', value: '1' },
    ]);
  });

  it('is case sensitive for keys', () => {
    expect(parseLxcFeatures('NESTING=1')).toEqual([{ key: 'NESTING', value: '1' }]);
  });
});

describe('serializeLxcFeatures', () => {
  it('gives an empty string for no entries', () => {
    expect(serializeLxcFeatures([])).toBe('');
  });

  it('joins key=value pairs and bare keys', () => {
    expect(
      serializeLxcFeatures([
        { key: 'nesting', value: '1' },
        { key: 'foo', value: undefined },
        { key: 'mount', value: 'nfs;cifs' },
        { key: 'x', value: '' },
      ]),
    ).toBe('nesting=1,foo,mount=nfs;cifs,x=');
  });

  it.each(['nesting=1', 'keyctl=1,nesting=1', 'nesting=0,foo,mount=nfs;cifs,force_rw_sys=1'])(
    'round-trips %s',
    (v) => {
      expect(serializeLxcFeatures(parseLxcFeatures(v))).toBe(v);
    },
  );

  it('normalises whitespace and repeated keys on the way through', () => {
    expect(serializeLxcFeatures(parseLxcFeatures(' nesting = 1 ,, keyctl=1,nesting=0 '))).toBe(
      'nesting=0,keyctl=1',
    );
  });
});

describe('mergeLxcFeatures: from nothing', () => {
  it.each([undefined, '', '   ', null, 0, {}])('turns nesting on from %j', (cur) => {
    expect(mergeLxcFeatures(cur, { nesting: true })).toEqual({
      value: 'nesting=1',
      changed: true,
      widened: ['nesting'],
    });
  });

  it.each([
    ['empty changes', {}],
    ['nesting false', { nesting: false }],
  ] as [string, LxcFeaturesInput][])('gives undefined and no change for %s', (_n, changes) => {
    expect(mergeLxcFeatures(undefined, changes)).toEqual({
      value: undefined,
      changed: false,
      widened: [],
    });
  });

  it('treats a blank current string like nothing', () => {
    expect(mergeLxcFeatures('  ', {})).toEqual({ value: undefined, changed: false, widened: [] });
    expect(mergeLxcFeatures('', { nesting: false })).toEqual({
      value: undefined,
      changed: false,
      widened: [],
    });
  });

  it('treats a non-string current value like nothing', () => {
    expect(mergeLxcFeatures(5, {})).toEqual({ value: undefined, changed: false, widened: [] });
  });
});

describe('mergeLxcFeatures: merging keeps what is there', () => {
  it('keeps another flag that is already set', () => {
    expect(mergeLxcFeatures('keyctl=1', { nesting: true })).toEqual({
      value: 'keyctl=1,nesting=1',
      changed: true,
      widened: ['nesting'],
    });
  });

  it('keeps a flag and a mount list that are already set', () => {
    expect(mergeLxcFeatures('keyctl=1,mount=nfs', { nesting: true })).toEqual({
      value: 'keyctl=1,mount=nfs,nesting=1',
      changed: true,
      widened: ['nesting'],
    });
  });

  it('keeps unknown keys such as force_rw_sys', () => {
    expect(mergeLxcFeatures('force_rw_sys=1', { nesting: true })).toEqual({
      value: 'force_rw_sys=1,nesting=1',
      changed: true,
      widened: ['nesting'],
    });
  });

  it('keeps unknown keys without a value', () => {
    expect(mergeLxcFeatures('foo', { nesting: true }).value).toBe('foo,nesting=1');
  });

  it('keeps unknown keys when turning a flag off', () => {
    expect(mergeLxcFeatures('force_rw_sys=1,nesting=1', { nesting: false })).toEqual({
      value: 'force_rw_sys=1',
      changed: true,
      widened: [],
    });
  });

  it('keeps the existing order and appends nesting at the end', () => {
    expect(mergeLxcFeatures('mknod=1,fuse=1,mount=nfs;cifs,foo', { nesting: true })).toEqual({
      value: 'mknod=1,fuse=1,mount=nfs;cifs,foo,nesting=1',
      changed: true,
      widened: ['nesting'],
    });
  });

  it('keeps force_rw_sys=1 and bare unknown keys when nesting is turned on', () => {
    expect(mergeLxcFeatures('force_rw_sys=1,foo', { nesting: true }).value).toBe(
      'force_rw_sys=1,foo,nesting=1',
    );
  });

  it('leaves an existing =0 entry of another key alone', () => {
    expect(mergeLxcFeatures('fuse=0', { nesting: true }).value).toBe('fuse=0,nesting=1');
  });

  it('does not mutate its input', () => {
    const changes: LxcFeaturesInput = { nesting: true };
    const copy = structuredClone(changes);
    mergeLxcFeatures('keyctl=1', changes);
    expect(changes).toEqual(copy);
  });
});

describe('mergeLxcFeatures: turning off', () => {
  it('removes the entry and writes no =0', () => {
    expect(mergeLxcFeatures('nesting=1,keyctl=1', { nesting: false })).toEqual({
      value: 'keyctl=1',
      changed: true,
      widened: [],
    });
  });

  it('removes the entry in the middle', () => {
    expect(mergeLxcFeatures('keyctl=1,nesting=1,fuse=1', { nesting: false }).value).toBe(
      'keyctl=1,fuse=1',
    );
  });

  it('gives undefined when the last flag is removed', () => {
    expect(mergeLxcFeatures('nesting=1', { nesting: false })).toEqual({
      value: undefined,
      changed: true,
      widened: [],
    });
  });

  it('removes a flag that is written in a different style (nesting=yes)', () => {
    expect(mergeLxcFeatures('nesting=yes,keyctl=1', { nesting: false }).value).toBe('keyctl=1');
  });

  it('is a no-op for false on an absent flag, returning the current string untouched', () => {
    expect(mergeLxcFeatures('keyctl=1', { nesting: false })).toEqual({
      value: 'keyctl=1',
      changed: false,
      widened: [],
    });
  });

  it('is a no-op for false on an existing =0, returning the current string untouched', () => {
    expect(mergeLxcFeatures('nesting=0', { nesting: false })).toEqual({
      value: 'nesting=0',
      changed: false,
      widened: [],
    });
  });

  it('returns the current string byte for byte (whitespace included) on a no-op', () => {
    expect(mergeLxcFeatures(' keyctl=1 , nesting=0 ', { nesting: false }).value).toBe(
      ' keyctl=1 , nesting=0 ',
    );
  });

  it('keeps remaining =0 entries (never writes new ones, but does not rewrite old ones)', () => {
    expect(mergeLxcFeatures('nesting=1,keyctl=0', { nesting: false })).toEqual({
      value: 'keyctl=0',
      changed: true,
      widened: [],
    });
  });
});

describe('mergeLxcFeatures: no-op detection', () => {
  it('detects true on an enabled flag', () => {
    expect(mergeLxcFeatures('nesting=1', { nesting: true })).toEqual({
      value: 'nesting=1',
      changed: false,
      widened: [],
    });
  });

  it('is not changed when nesting is not the first entry', () => {
    expect(mergeLxcFeatures('keyctl=1,nesting=1', { nesting: true })).toEqual({
      value: 'keyctl=1,nesting=1',
      changed: false,
      widened: [],
    });
  });

  it('is not changed when whitespace differs, and returns the current string untouched', () => {
    expect(mergeLxcFeatures(' nesting = 1 , keyctl=1 ', { nesting: true })).toEqual({
      value: ' nesting = 1 , keyctl=1 ',
      changed: false,
      widened: [],
    });
  });

  it.each(['nesting=yes', 'nesting=on', 'nesting=true', 'nesting=YES', 'nesting=True'])(
    'treats %s as already on',
    (cur) => {
      expect(mergeLxcFeatures(cur, { nesting: true })).toEqual({
        value: cur,
        changed: false,
        widened: [],
      });
    },
  );

  it.each(['nesting=0', 'nesting=no', 'nesting=off', 'nesting=false', 'nesting', 'nesting='])(
    'treats %s as off and rewrites it in place',
    (cur) => {
      expect(mergeLxcFeatures(cur, { nesting: true })).toEqual({
        value: 'nesting=1',
        changed: true,
        widened: ['nesting'],
      });
    },
  );

  it('rewrites an existing off entry in place, keeping its position', () => {
    expect(mergeLxcFeatures('keyctl=1,nesting=0,fuse=1', { nesting: true })).toEqual({
      value: 'keyctl=1,nesting=1,fuse=1',
      changed: true,
      widened: ['nesting'],
    });
  });

  it('collapses a repeated key when something changes', () => {
    expect(mergeLxcFeatures('nesting=1,nesting=0', { nesting: true })).toEqual({
      value: 'nesting=1',
      changed: true,
      widened: ['nesting'],
    });
  });

  it('uses the last value of a repeated key for the no-op check', () => {
    expect(mergeLxcFeatures('nesting=0,nesting=1', { nesting: true })).toEqual({
      value: 'nesting=0,nesting=1',
      changed: false,
      widened: [],
    });
  });

  it('treats nesting=0 and an absent nesting as the same when turning it off', () => {
    expect(mergeLxcFeatures('nesting=0,keyctl=1', { nesting: false })).toEqual({
      value: 'nesting=0,keyctl=1',
      changed: false,
      widened: [],
    });
    expect(mergeLxcFeatures('keyctl=1', { nesting: false }).changed).toBe(false);
  });

  it('ignores entry order and whitespace for the no-op check', () => {
    expect(
      mergeLxcFeatures('  mount=nfs;cifs ,nesting = yes,  keyctl=1', { nesting: true }),
    ).toEqual({
      value: '  mount=nfs;cifs ,nesting = yes,  keyctl=1',
      changed: false,
      widened: [],
    });
  });

  it('preserves non-boolean entries such as mount=nfs;cifs verbatim when nesting changes', () => {
    expect(mergeLxcFeatures('mount=nfs;cifs,keyctl=1,nesting=1', { nesting: false })).toEqual({
      value: 'mount=nfs;cifs,keyctl=1',
      changed: true,
      widened: [],
    });
  });

  it('an empty change object leaves any value untouched', () => {
    expect(mergeLxcFeatures('nesting=0,foo', {})).toEqual({
      value: 'nesting=0,foo',
      changed: false,
      widened: [],
    });
  });
});

describe('mergeLxcFeatures: invariants', () => {
  const currents = [
    undefined,
    '',
    'nesting=1',
    'nesting=0',
    'keyctl=1,nesting=0,fuse=1',
    'mount=nfs;cifs',
    'force_rw_sys=1,foo',
    ' nesting=yes , mount=nfs ',
  ];
  const changeSets: LxcFeaturesInput[] = [{}, { nesting: true }, { nesting: false }];

  it('never gives an empty string and never writes =0 for a requested change', () => {
    for (const cur of currents) {
      for (const changes of changeSets) {
        const r = mergeLxcFeatures(cur, changes);
        expect(r.value, `${String(cur)} + ${JSON.stringify(changes)}`).not.toBe('');
        if (r.changed && r.value !== undefined) {
          for (const flag of ['nesting'] as const) {
            if (changes[flag] !== undefined) {
              expect(r.value, `${String(cur)} + ${JSON.stringify(changes)}`).not.toMatch(
                new RegExp(`(^|,)${flag}=0(,|$)`),
              );
            }
          }
        }
      }
    }
  });

  it('is idempotent: merging the result again changes nothing', () => {
    for (const cur of currents) {
      for (const changes of changeSets) {
        const first = mergeLxcFeatures(cur, changes);
        const second = mergeLxcFeatures(first.value, changes);
        expect(second.changed, `${String(cur)} + ${JSON.stringify(changes)}`).toBe(false);
        expect(second.widened).toEqual([]);
        expect(second.value).toBe(first.value);
      }
    }
  });

  it('has widened only when changed', () => {
    for (const cur of currents) {
      for (const changes of changeSets) {
        const r = mergeLxcFeatures(cur, changes);
        if (!r.changed) expect(r.widened).toEqual([]);
      }
    }
  });
});

describe('lxcFeatureNotes', () => {
  it('gives [] for []', () => {
    expect(lxcFeatureNotes([])).toEqual([]);
  });

  it('gives a nesting note starting with its name', () => {
    const notes = lxcFeatureNotes(['nesting']);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^nesting: /);
    expect(notes[0]).toContain('procfs/sysfs');
  });

  it.each(['force_rw_sys', 'keyctl', 'fuse', 'mknod', 'mount=nfs'])(
    'gives the generic note for %s',
    (name) => {
      expect(lxcFeatureNotes([name])).toEqual([
        `${name}: widens what the container may do on the host; check the Proxmox VE documentation.`,
      ]);
    },
  );

  it('keeps the order and count for a mixed list', () => {
    const notes = lxcFeatureNotes(['foo', 'nesting', 'bar']);
    expect(notes).toHaveLength(3);
    expect(notes[0]).toMatch(/^foo: widens what the container may do/);
    expect(notes[1]).toMatch(/^nesting: exposes/);
    expect(notes[2]).toMatch(/^bar: widens what the container may do/);
  });

  it('gives a note for every entry mergeLxcFeatures can put into widened', () => {
    const { widened } = mergeLxcFeatures(undefined, { nesting: true });
    expect(widened).toEqual(['nesting']);
    const notes = lxcFeatureNotes(widened);
    expect(notes).toHaveLength(widened.length);
    expect(notes[0]).toMatch(/^nesting: /);
  });

  it('gives a generic string note for a name from Object.prototype', () => {
    const [note] = lxcFeatureNotes(['constructor']);
    expect(note).toBe(
      'constructor: widens what the container may do on the host; check the Proxmox VE documentation.',
    );
  });
});

describe('qemuAgentEnabled', () => {
  it.each([
    [undefined, false],
    [null, false],
    ['', false],
    ['  ', false],
    ['1', true],
    ['0', false],
    [1, true],
    [0, false],
    [2, false],
    [true, true],
    [false, false],
    ['enabled=1', true],
    ['enabled=0', false],
    ['enabled=yes', true],
    ['enabled=on', true],
    ['enabled=true', true],
    ['enabled=no', false],
    ['enabled=off', false],
    ['enabled=ON', true],
    ['enabled = 1', true],
    [' 1 ', true],
    ['1,fstrim_cloned_disks=1', true],
    ['0,fstrim_cloned_disks=1', false],
    ['fstrim_cloned_disks=1,enabled=1', true],
    ['enabled=1,type=isa', true],
    ['enabled=0,type=isa', false],
    ['type=virtio', false],
    ['fstrim_cloned_disks=1', false],
    ['fstrim_cloned_disks=1,type=isa', false],
    [{}, false],
    [['1'], false],
  ])('%j → %s', (v, expected) => {
    expect(qemuAgentEnabled(v)).toBe(expected);
  });
});

describe('mergeQemuAgent', () => {
  it.each([
    [undefined, true, '1'],
    [undefined, false, '0'],
    [null, true, '1'],
    ['', true, '1'],
    ['  ', false, '0'],
    [{}, true, '1'],
    ['0', true, '1'],
    ['1', false, '0'],
    ['1', true, '1'],
    ['0', false, '0'],
    [1, false, '0'],
    [0, true, '1'],
    [true, false, '0'],
    [false, true, '1'],
  ])('%j, %s → %s', (cur, enabled, expected) => {
    expect(mergeQemuAgent(cur, enabled)).toBe(expected);
  });

  it('keeps sub-options verbatim and in order, with a bare enabled part staying bare', () => {
    expect(mergeQemuAgent('1,fstrim_cloned_disks=1', false)).toBe('0,fstrim_cloned_disks=1');
    expect(mergeQemuAgent('0,fstrim_cloned_disks=1,type=isa', true)).toBe(
      '1,fstrim_cloned_disks=1,type=isa',
    );
  });

  it('keeps the enabled= form', () => {
    expect(mergeQemuAgent('enabled=0,type=isa', true)).toBe('enabled=1,type=isa');
    expect(mergeQemuAgent('enabled=1,type=isa', false)).toBe('enabled=0,type=isa');
    expect(mergeQemuAgent('enabled=yes', false)).toBe('enabled=0');
  });

  it('keeps the position of the enabled part', () => {
    expect(mergeQemuAgent('fstrim_cloned_disks=1,enabled=1', false)).toBe(
      'fstrim_cloned_disks=1,enabled=0',
    );
  });

  it('normalises whitespace around the enabled part', () => {
    expect(mergeQemuAgent(' enabled = 1 , type=isa', false)).toBe('enabled=0,type=isa');
  });

  it('prepends the enabled part when there is none', () => {
    expect(mergeQemuAgent('type=virtio', true)).toBe('1,type=virtio');
    expect(mergeQemuAgent('fstrim_cloned_disks=1,type=isa', false)).toBe(
      '0,fstrim_cloned_disks=1,type=isa',
    );
  });

  it('round-trips with qemuAgentEnabled', () => {
    for (const cur of [undefined, '', '1', '0', 'enabled=1,type=isa', 'type=virtio', 1, false]) {
      for (const enabled of [true, false]) {
        expect(qemuAgentEnabled(mergeQemuAgent(cur, enabled)), `${String(cur)}`).toBe(enabled);
      }
    }
  });
});

describe('serializeHotplug', () => {
  it('gives 0 for []', () => {
    expect(serializeHotplug([])).toBe('0');
  });

  it('joins in the given order', () => {
    expect(serializeHotplug(['disk', 'network', 'usb'])).toBe('disk,network,usb');
  });

  it('deduplicates', () => {
    expect(serializeHotplug(['network', 'disk', 'network', 'disk'])).toBe('network,disk');
  });

  it('handles a single value and all values', () => {
    expect(serializeHotplug(['cpu'])).toBe('cpu');
    expect(serializeHotplug(QEMU_HOTPLUG)).toBe('network,disk,usb,memory,cpu,cloudinit');
  });
});

describe('sameHotplug', () => {
  it('is false for undefined and null', () => {
    expect(sameHotplug(undefined, [])).toBe(false);
    expect(sameHotplug(undefined, ['network'])).toBe(false);
    expect(sameHotplug(null, [])).toBe(false);
  });

  it.each(['0', '', '  ', 0])('treats %j as off', (cur) => {
    expect(sameHotplug(cur, [])).toBe(true);
    expect(sameHotplug(cur, ['network'])).toBe(false);
  });

  it.each(['1', 1, ' 1 '])('expands the shorthand %j to network,disk,usb', (cur) => {
    expect(sameHotplug(cur, ['network', 'disk', 'usb'])).toBe(true);
    expect(sameHotplug(cur, ['usb', 'network', 'disk'])).toBe(true);
    expect(sameHotplug(cur, ['network', 'disk'])).toBe(false);
    expect(sameHotplug(cur, ['network', 'disk', 'usb', 'memory'])).toBe(false);
    expect(sameHotplug(cur, [])).toBe(false);
  });

  it('ignores order', () => {
    expect(sameHotplug('network,disk,usb', ['usb', 'disk', 'network'])).toBe(true);
    expect(sameHotplug('usb,network', ['network', 'usb'])).toBe(true);
  });

  it('ignores duplicates on both sides', () => {
    expect(sameHotplug('network,network', ['network'])).toBe(true);
    expect(sameHotplug('network', ['network', 'network'])).toBe(true);
  });

  it('ignores whitespace around items', () => {
    expect(sameHotplug(' network , disk ', ['disk', 'network'])).toBe(true);
  });

  it('detects differences', () => {
    expect(sameHotplug('network', ['network', 'disk'])).toBe(false);
    expect(sameHotplug('network,disk', ['network'])).toBe(false);
    expect(sameHotplug('network', ['disk'])).toBe(false);
    expect(sameHotplug('network,disk,usb', [])).toBe(false);
  });

  it('works for every single value against its own serialisation', () => {
    for (const h of QEMU_HOTPLUG) {
      expect(sameHotplug(serializeHotplug([h]), [h])).toBe(true);
    }
    const all: QemuHotplug[] = [...QEMU_HOTPLUG];
    expect(sameHotplug(serializeHotplug(all), all)).toBe(true);
    expect(sameHotplug(serializeHotplug([]), [])).toBe(true);
  });
});

describe('QEMU_OSTYPES', () => {
  it('lists the Proxmox guest OS types', () => {
    expect([...QEMU_OSTYPES]).toEqual([
      'l26',
      'l24',
      'win11',
      'win10',
      'win8',
      'win7',
      'solaris',
      'other',
    ]);
  });

  it('has no duplicates and no characters that need escaping', () => {
    expect(new Set(QEMU_OSTYPES).size).toBe(QEMU_OSTYPES.length);
    for (const t of QEMU_OSTYPES) expect(t).toMatch(/^[a-z0-9]+$/);
  });
});

describe('QEMU_HOTPLUG', () => {
  it('lists the accepted hotplug values', () => {
    expect([...QEMU_HOTPLUG]).toEqual(['network', 'disk', 'usb', 'memory', 'cpu', 'cloudinit']);
  });
});

describe('CPU_TYPE_RE', () => {
  it.each([
    'host',
    'kvm64',
    'qemu64',
    'x86-64-v2-AES',
    'x86-64-v3',
    'EPYC-Rome',
    'Skylake-Server-IBRS',
    'custom-mymodel',
    'a',
    'a.b_c-d',
    'a'.repeat(64),
  ])('accepts %s', (v) => {
    expect(CPU_TYPE_RE.test(v)).toBe(true);
  });

  it.each([
    '',
    'host,flags=+aes',
    'host,hidden=1',
    'host flags',
    ' host',
    'host ',
    'cputype=host',
    'host=1',
    'host;x',
    'host\n',
    'host\nfoo',
    '-host',
    '.host',
    '_host',
    'a'.repeat(65),
    'hôst',
  ])('rejects %j', (v) => {
    expect(CPU_TYPE_RE.test(v)).toBe(false);
  });
});

describe('MACHINE_RE', () => {
  it.each([
    'pc',
    'q35',
    'virt',
    'pc-i440fx-9.0',
    'pc-i440fx-2.12',
    'pc-i440fx-8.1+pve1',
    'pc-i440fx-5.1.pxe',
    'pc-q35-9.2+pve1',
    'pc-q35-8.1',
    'pc-q35-9.0.pxe',
    'pc-9.0',
    'virt-9.0',
    'virt-8.2',
    'virt-9.0+pve1',
  ])('accepts %s', (v) => {
    expect(MACHINE_RE.test(v)).toBe(true);
  });

  it.each([
    '',
    'q35,viommu=intel',
    'pc,foo=bar',
    'q35,',
    'q35=1',
    'machine=q35',
    'q35 ',
    ' q35',
    'q 35',
    'q35\n',
    'q35\nfoo',
    'q35;x',
    'PC',
    'Q35',
    'pc-q35',
    'pc-i440fx',
    'pc-q35-',
    'pc-q35-9',
    'pc-q35-9.2+pve',
    'pc-q35-9.2,viommu=intel',
    'pc-i440fx-9.0,foo=1',
    'virt-',
    'virt-9.0,gic-version=3',
    'microvm',
    '../q35',
  ])('rejects %j', (v) => {
    expect(MACHINE_RE.test(v)).toBe(false);
  });
});
