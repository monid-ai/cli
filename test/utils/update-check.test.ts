import { describe, it, expect } from 'bun:test';
import {
  applyUpdateNote,
  fetchLatestVersion,
  getUpdateMessage,
  isNewerVersion,
  type UpdateInfo,
} from '../../src/utils/update-check.js';

const info: UpdateInfo = { currentVersion: '1.0.0', latestVersion: '1.1.0' };

/** Capture everything written to stderr while `fn` runs. */
function captureStderr(fn: () => void): string[] {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    fn();
  } finally {
    console.error = original;
  }
  return lines;
}

describe('isNewerVersion', () => {
  it('returns true when latest is strictly newer', () => {
    expect(isNewerVersion('1.0.0', '1.1.0')).toBe(true);
  });

  it('returns false when versions are equal', () => {
    expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false);
  });

  it('returns false when latest is older', () => {
    expect(isNewerVersion('2.0.0', '1.9.9')).toBe(false);
  });
});

describe('getUpdateMessage', () => {
  it('updates with npm install @latest and no longer sends agents to download the skill', () => {
    // The skill ships in the package now; its Setup steps write it out with `monid skill get`.
    expect(getUpdateMessage(info)).toEqual([
      'Update available: 1.0.0 → 1.1.0.',
      'Run `npm install -g @monid-ai/cli@latest` to update monid-cli.',
    ]);
  });
});

describe('applyUpdateNote', () => {
  it('adds a notes array to a plain object', () => {
    const out = applyUpdateNote({ foo: 'bar' }, info) as Record<string, unknown>;
    expect(out.foo).toBe('bar');
    expect(out.notes).toEqual([getUpdateMessage(info).join(' ')]);
  });

  it('appends to an existing notes array rather than replacing it', () => {
    const out = applyUpdateNote({ notes: ['existing'] }, info) as Record<string, unknown>;
    expect(out.notes).toEqual(['existing', getUpdateMessage(info).join(' ')]);
  });

  it('passes through primitives and null unchanged', () => {
    expect(applyUpdateNote(null, info)).toBeNull();
    expect(applyUpdateNote('str', info)).toBe('str');
    expect(applyUpdateNote(42, info)).toBe(42);
  });

  it('does not silently drop the notice for a top-level array', () => {
    // A `notes` property set directly on an array is NOT serialized by
    // JSON.stringify (only indexed elements survive), so embedding it the
    // same way as for objects would make the update notice disappear from
    // `--json` output entirely (e.g. `monid keys list --json`).
    const input = [{ label: 'a' }, { label: 'b' }];
    let out: unknown;
    captureStderr(() => {
      out = applyUpdateNote(input, info);
    });

    expect(out).toBe(input);
    expect(JSON.parse(JSON.stringify(out))).toEqual(input);
  });

  it('surfaces the notice via stderr when the data is a top-level array', () => {
    const input = [{ label: 'a' }];
    const lines = captureStderr(() => {
      applyUpdateNote(input, info);
    });

    const combined = lines.join('\n');
    expect(combined).toContain(info.currentVersion);
    expect(combined).toContain(info.latestVersion);
  });
});

describe('fetchLatestVersion', () => {
  it('gives up when the registry sends headers but never finishes the body', async () => {
    const originalFetch = globalThis.fetch;
    // Headers arrive at once; the body hangs until the abort signal fires.
    globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        json: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          }),
      } as unknown as Response)) as typeof fetch;
    try {
      const started = Date.now();
      const result = await fetchLatestVersion(50);
      expect(result).toBeNull();
      // Bounded by the timeout, not hanging on the body.
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('cancels the body of a non-OK response instead of leaving it open', async () => {
    const originalFetch = globalThis.fetch;
    let aborted = false;
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return Promise.resolve({ ok: false, status: 503, json: () => new Promise(() => {}) } as unknown as Response);
    }) as typeof fetch;
    try {
      expect(await fetchLatestVersion(50)).toBeNull();
      expect(aborted).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('returns the version when the body completes in time', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ version: '9.9.9' }),
      } as unknown as Response)) as typeof fetch;
    try {
      expect(await fetchLatestVersion(50)).toBe('9.9.9');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
