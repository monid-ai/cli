import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import yaml from 'yaml';

/** fs calls the store makes; tests swap them to simulate sandboxes and Windows. */
export interface StoreFs {
  mkdirSync: (path: string, opts: { recursive: true }) => unknown;
  readFileSync: (path: string, encoding: 'utf8') => string;
  writeFileSync: (path: string, data: string, opts?: { mode?: number }) => void;
  renameSync: (from: string, to: string) => void;
  rmSync: (path: string, opts: { force: true }) => void;
  chmodSync: (path: string, mode: number) => void;
  statSync: (path: string) => { mode: number };
  realpathSync: (path: string) => string;
}

// Looked up on each call (not bound at import) so tests can stand in for a
// platform that refuses a rename.
const realFs: StoreFs = {
  mkdirSync: (p, o) => fs.mkdirSync(p, o),
  readFileSync: (p, e) => fs.readFileSync(p, e),
  writeFileSync: (p, d, o) => fs.writeFileSync(p, d, o),
  renameSync: (a, b) => fs.renameSync(a, b),
  rmSync: (p, o) => fs.rmSync(p, o),
  chmodSync: (p, m) => fs.chmodSync(p, m),
  statSync: (p) => fs.statSync(p),
  realpathSync: (p) => fs.realpathSync(p),
};

/**
 * A YAML file of top-level keys, read on every `get` and replaced on `set`.
 *
 * It replaces `conf`, whose atomic write (via `atomically`) copies the old
 * file's uid/gid onto the temp file with chown. In agent sandboxes and
 * user-namespaced VMs the CLI often runs as (mapped) root while the files
 * carry an unmapped group such as `nogroup` (65534): chown then fails with
 * EPERM, which `atomically` only forgives for non-root users, so `monid keys
 * add` died. The CLI only ever writes its own files, so it never chowns.
 *
 * The write is still atomic where it can be (temp file + rename), but a
 * rename that the platform refuses (Windows: EPERM/EACCES/EBUSY when an
 * antivirus, indexer or another `monid` holds the target; EXDEV) falls back
 * to writing the file in place, as does a directory that refuses new files.
 */
export class YamlStore<T extends object> {
  readonly path: string;

  constructor(
    dir: string,
    name: string,
    private readonly mode: number = 0o666,
    private readonly io: StoreFs = realFs,
  ) {
    this.path = join(dir, `${name}.yaml`);
  }

  /** Whole file; `{}` when it does not exist yet. Never writes. */
  get store(): Partial<T> {
    let text: string;
    try {
      text = this.io.readFileSync(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
    const parsed: unknown = yaml.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Partial<T>) : {};
  }

  get<K extends keyof T>(key: K): T[K] | undefined {
    return this.store[key];
  }

  set<K extends keyof T>(key: K, value: T[K]): void;
  set(values: Partial<T>): void;
  set(keyOrValues: keyof T | Partial<T>, value?: unknown): void {
    const next: Record<string, unknown> = { ...this.store };
    if (typeof keyOrValues === 'object' && keyOrValues !== null) {
      Object.assign(next, keyOrValues);
    } else {
      next[keyOrValues as string] = value;
    }
    this.write(yaml.stringify(next));
  }

  private write(data: string): void {
    const io = this.io;
    io.mkdirSync(dirname(this.path), { recursive: true });
    // A symlinked config file (dotfiles managed elsewhere) is updated where
    // it points; renaming over the link itself would replace it.
    const target = this.realPath();

    const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      try {
        io.writeFileSync(tmp, data, { mode: this.mode });
      } catch (err) {
        // The dir refuses new files but the file itself may be writable.
        if (!refused(err)) throw err;
        this.writeInPlace(target, data);
        return;
      }
      try {
        io.renameSync(tmp, target);
        return;
      } catch (err) {
        if (!refused(err)) throw err;
      }
      this.writeInPlace(target, data);
    } finally {
      // Covers a temp file left half written by a failed write, too.
      try {
        io.rmSync(tmp, { force: true });
      } catch {
        // A stray temp file is harmless.
      }
    }
  }

  /** `path` with symlinks resolved; `path` itself when it does not exist yet. */
  private realPath(): string {
    try {
      return this.io.realpathSync(this.path);
    } catch {
      return this.path;
    }
  }

  /**
   * The fallback when a temp file or a rename is refused. `writeFileSync`
   * applies `mode` only to a file it creates, so tighten an existing file
   * first: an older credentials file may be world-readable, and the key must
   * not be written into it as it is.
   */
  private writeInPlace(target: string, data: string): void {
    const io = this.io;
    const restricted = (this.mode & 0o077) === 0;
    if (restricted && process.platform !== 'win32') {
      try {
        io.chmodSync(target, this.mode);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // No file yet: writeFileSync creates it with `mode`. Otherwise go on
        // only if the file is already no more open than `mode`.
        if (code !== 'ENOENT' && (io.statSync(target).mode & 0o077) !== 0) throw err;
      }
    }
    io.writeFileSync(target, data, { mode: this.mode });
  }
}

/**
 * Errors a platform or sandbox raises when it refuses a new file or a
 * rename but may still let the file itself be written. Anything else (a full
 * disk, an I/O error) must not touch the existing file: an in-place write
 * truncates it first, and a failed one would lose the saved keys.
 */
const REFUSED = new Set(['EACCES', 'EPERM', 'EBUSY', 'EXDEV']);

function refused(err: unknown): boolean {
  return REFUSED.has((err as NodeJS.ErrnoException)?.code ?? '');
}
