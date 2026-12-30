import { describe, expect, it } from 'bun:test';
import { YamlStore, type StoreFs } from '../../src/config/store.js';

/** In-memory fs whose rename / temp-file creation can be refused. */
function memFs(
  opts: {
    refuseRename?: string;
    refuseNewFiles?: boolean;
    /** Temp-file writes fail with this code after leaving a partial file. */
    failTempWrite?: string;
    refuseChmod?: boolean;
    /** Symlinks: link path -> target path. */
    links?: Record<string, string>;
  } = {},
) {
  const files = new Map<string, string>();
  const modes = new Map<string, number>();
  const calls: string[] = [];
  const err = (code: string) => Object.assign(new Error(code), { code });
  const io: StoreFs = {
    mkdirSync: () => undefined,
    readFileSync: (p) => {
      const v = files.get(opts.links?.[p] ?? p);
      if (v === undefined) throw err('ENOENT');
      return v;
    },
    writeFileSync: (p, d, o) => {
      calls.push(`write ${p}`);
      if (opts.refuseNewFiles && !files.has(p) && p.includes('.tmp-')) throw err('EACCES');
      if (opts.failTempWrite && p.includes('.tmp-')) {
        files.set(p, d.slice(0, 3));
        throw err(opts.failTempWrite);
      }
      if (!files.has(p)) modes.set(p, o?.mode ?? 0o666);
      files.set(p, d);
    },
    renameSync: (a, b) => {
      calls.push(`rename ${a}`);
      if (opts.refuseRename) throw err(opts.refuseRename);
      files.set(b, files.get(a)!);
      modes.set(b, modes.get(a)!);
      files.delete(a);
    },
    rmSync: (p) => void files.delete(p),
    chmodSync: (p, m) => {
      calls.push(`chmod ${p}`);
      if (!files.has(p)) throw err('ENOENT');
      if (opts.refuseChmod) throw err('EPERM');
      modes.set(p, m);
    },
    realpathSync: (p) => {
      const real = opts.links?.[p] ?? p;
      if (!files.has(real)) throw err('ENOENT');
      return real;
    },
    statSync: (p) => {
      if (!files.has(p)) throw err('ENOENT');
      return { mode: modes.get(p)! };
    },
  };
  return { io, files, modes, calls };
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
    expect([...files.keys()]).toEqual([s.path]);
  });

  for (const code of ['EPERM', 'EACCES', 'EBUSY', 'EXDEV']) {
    it(`writes in place when rename fails with ${code}`, () => {
      const { io, files } = memFs({ refuseRename: code });
      const s = new YamlStore<S>('/cfg', 'config', 0o600, io);
      s.set('a', 'x');
      expect(s.get('a')).toBe('x');
      expect([...files.keys()]).toEqual([s.path]);
    });
  }

  it('writes in place when the directory refuses new files', () => {
    const { io, files } = memFs({ refuseNewFiles: true });
    const s = new YamlStore<S>('/cfg', 'config', 0o600, io);
    files.set(s.path, 'a: old\nb: 1\n');
    s.set('a', 'new');
    expect(s.store).toEqual({ a: 'new', b: 1 });
  });

  for (const code of ['ENOSPC', 'EIO']) {
    it(`keeps the existing file and cleans up when the temp write fails with ${code}`, () => {
      const { io, files } = memFs({ failTempWrite: code });
      const s = new YamlStore<S>('/cfg', 'credentials', 0o600, io);
      files.set(s.path, 'a: saved\n');
      expect(() => s.set('b', 2)).toThrow(code);
      expect(s.store).toEqual({ a: 'saved' });
      expect([...files.keys()]).toEqual([s.path]);
    });
  }

  it('removes a half-written temp file before writing in place', () => {
    const { io, files } = memFs({ failTempWrite: 'EACCES' });
    const s = new YamlStore<S>('/cfg', 'config', 0o600, io);
    s.set('a', 'x');
    expect(s.get('a')).toBe('x');
    expect([...files.keys()]).toEqual([s.path]);
  });

  if (process.platform !== 'win32') {
    it('tightens a world-readable credentials file before writing in place', () => {
      const { io, files, modes } = memFs({ refuseRename: 'EPERM' });
      const s = new YamlStore<S>('/cfg', 'credentials', 0o600, io);
      files.set(s.path, 'a: old\n');
      modes.set(s.path, 0o644);
      s.set('a', 'secret');
      expect(s.get('a')).toBe('secret');
      expect(modes.get(s.path)).toBe(0o600);
    });

    it('refuses to write a key into a world-readable file it cannot tighten', () => {
      const { io, files, modes } = memFs({ refuseRename: 'EPERM', refuseChmod: true });
      const s = new YamlStore<S>('/cfg', 'credentials', 0o600, io);
      files.set(s.path, 'a: old\n');
      modes.set(s.path, 0o644);
      expect(() => s.set('a', 'secret')).toThrow('EPERM');
      expect(s.store).toEqual({ a: 'old' });
    });
  }

  it('leaves the mode of a shared config file alone', () => {
    const { io, files, calls } = memFs({ refuseRename: 'EPERM' });
    const s = new YamlStore<S>('/cfg', 'config', undefined, io);
    files.set(s.path, 'a: old\n');
    s.set('a', 'new');
    expect(calls.some((c) => c.startsWith('chmod '))).toBe(false);
  });

  it('updates the target of a symlinked file instead of replacing the link', () => {
    const links: Record<string, string> = {};
    const { io, files } = memFs({ links });
    const s = new YamlStore<S>('/cfg', 'config', 0o600, io);
    links[s.path] = '/dotfiles/monid-config.yaml';
    files.set('/dotfiles/monid-config.yaml', 'a: old\nb: 1\n');
    s.set('a', 'new');
    expect(s.store).toEqual({ a: 'new', b: 1 });
    expect(files.get('/dotfiles/monid-config.yaml')).toBe('a: new\nb: 1\n');
    expect(files.has(s.path)).toBe(false);
  });
});
