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
}

// Looked up on each call (not bound at import) so tests can stand in for a
// platform that refuses a rename.
const realFs: StoreFs = {
  mkdirSync: (p, o) => fs.mkdirSync(p, o),
  readFileSync: (p, e) => fs.readFileSync(p, e),
  writeFileSync: (p, d, o) => fs.writeFileSync(p, d, o),
  renameSync: (a, b) => fs.renameSync(a, b),
  rmSync: (p, o) => fs.rmSync(p, o),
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

    const tmp = `${this.path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      io.writeFileSync(tmp, data, { mode: this.mode });
    } catch {
      // The dir refuses new files but the file itself may be writable.
      io.writeFileSync(this.path, data, { mode: this.mode });
      return;
    }

    try {
      io.renameSync(tmp, this.path);
      return;
    } catch {
      // Fall through: write in place, then drop the temp file.
    }
    try {
      io.writeFileSync(this.path, data, { mode: this.mode });
    } finally {
      try {
        io.rmSync(tmp, { force: true });
      } catch {
        // A stray temp file is harmless.
      }
    }
  }
}
