import { describe, expect, it } from 'bun:test';
import { YamlStore, type StoreFs } from '../../src/config/store.js';

/** In-memory fs whose rename / temp-file creation can be refused. */
function memFs(opts: { refuseRename?: string; refuseNewFiles?: boolean } = {}) {
  const files = new Map<string, string>();
  const calls: string[] = [];
  const err = (code: string) => Object.assign(new Error(code), { code });
  const io: StoreFs = {
    mkdirSync: () => undefined,
    readFileSync: (p) => {
      const v = files.get(p);
      if (v === undefined) throw err('ENOENT');
      return v;
    },
    writeFileSync: (p, d) => {
      calls.push(`write ${p}`);
      if (opts.refuseNewFiles && !files.has(p) && p.includes('.tmp-')) throw err('EACCES');
      files.set(p, d);
    },
    renameSync: (a, b) => {
      calls.push(`rename ${a}`);
      if (opts.refuseRename) throw err(opts.refuseRename);
      files.set(b, files.get(a)!);
      files.delete(a);
    },
    rmSync: (p) => void files.delete(p),
  };
  return { io, files, calls };
}

interface S { a?: string; b?: number }

describe('YamlStore', () => {
  it('reads {} for a missing file without writing it', () => {
    const { io, calls } = memFs();
    const s = new YamlStore<S>('/cfg', 'config', 0o600, io);
    expect(s.get('a')).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('replaces the file atomically and merges object sets', () => {
    const { io, files, calls } = memFs();
    const s = new YamlStore<S>('/cfg', 'config', 0o600, io);
    s.set('a', 'x');
    s.set({ b: 2 });
    expect(s.store).toEqual({ a: 'x', b: 2 });
    expect(calls.some((c) => c.startsWith('rename '))).toBe(true);
    expect([...files.keys()]).toEqual(['/cfg/config.yaml']);
  });

  for (const code of ['EPERM', 'EACCES', 'EBUSY', 'EXDEV']) {
    it(`writes in place when rename fails with ${code}`, () => {
      const { io, files } = memFs({ refuseRename: code });
      const s = new YamlStore<S>('/cfg', 'config', 0o600, io);
      s.set('a', 'x');
      expect(s.get('a')).toBe('x');
      expect([...files.keys()]).toEqual(['/cfg/config.yaml']);
    });
  }

  it('writes in place when the directory refuses new files', () => {
    const { io, files } = memFs({ refuseNewFiles: true });
    files.set('/cfg/config.yaml', 'a: old\n');
    const s = new YamlStore<S>('/cfg', 'config', 0o600, io);
    s.set('a', 'new');
    expect(s.get('a')).toBe('new');
  });
});
