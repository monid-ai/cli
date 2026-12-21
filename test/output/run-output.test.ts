import { describe, it, expect, afterAll, afterEach, spyOn } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  writeRunOutput,
  writeRunOutputJson,
  findOverflowLink,
  findOutputFiles,
  outputFilePath,
  resolveOutputSource,
  formatRunDetail,
  MAX_OUTPUT_FILE_BYTES,
} from '../../src/output/format.js';
import type { RunDetailResponse } from '../../src/api/types.js';

const dir = mkdtempSync(join(tmpdir(), 'monid-run-output-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Temp files a write to `path` left next to it. */
function tempFilesOf(path: string): string[] {
  return readdirSync(dir).filter((f) => f.startsWith(`${basename(path)}.`) && f.endsWith('.part'));
}

/** Build a completed run fixture, with overrides for output and pending states. */
function makeRun(overrides: Partial<RunDetailResponse>): RunDetailResponse {
  return {
    runId: 'run-a',
    caller: 'caller',
    provider: 'apify',
    endpoint: '/tweets',
    status: 'COMPLETED',
    price: {} as RunDetailResponse['price'],
    createdAt: '2026-10-26T00:00:00.000Z',
    ...overrides,
  };
}

describe('writeRunOutput', () => {
  it('writes the resolved output as pretty JSON', async () => {
    const path = join(dir, 'out.json');
    await writeRunOutput(makeRun({ output: { items: [1, 2] } }), path, true);
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ items: [1, 2] });
  });

  it('writes nothing while the run has no output yet', async () => {
    const path = join(dir, 'pending.json');
    await writeRunOutput(makeRun({ status: 'RUNNING' }), path, true);
    expect(existsSync(path)).toBe(false);
  });
});

// The overflow envelope exactly as the service injects it into `output`.
const envelope = {
  download_link: 'https://sfs.monid.ai/tok?e=1',
  content_type: 'application/json',
  link_expires_at: '2026-11-09T13:00:00.000Z',
  file_expires_at: '2026-11-16T12:00:00.000Z',
};

describe('findOverflowLink', () => {
  it('matches the overflow shape under data or file, on any SFS environment', () => {
    expect(findOverflowLink({ data: envelope })).toBe(envelope.download_link);
    expect(findOverflowLink({ file: envelope })).toBe(envelope.download_link);
    const { file_expires_at: _, ...noFileExpiry } = envelope;
    expect(findOverflowLink({ data: noFileExpiry })).toBe(envelope.download_link);
    const dev = { ...envelope, download_link: 'https://sfs.dev.monid.ai/tok' };
    expect(findOverflowLink({ data: dev })).toBe(dev.download_link);
  });

  it('ignores file results and look-alikes', () => {
    // A media artifact next to provider fields (OpenAI image) is the result itself.
    expect(findOverflowLink({ size: '1024x640', usage: {}, image: { ...envelope, content_type: 'image/png' } })).toBeUndefined();
    // A provider-hosted URL (Seedance).
    expect(findOverflowLink({ id: 'cgt', content: { video_url: 'https://cdn/out.mp4' } })).toBeUndefined();
    // A provider body that happens to use the key, or a link off our host.
    expect(findOverflowLink({ data: { download_link: 'https://x.example/f' } })).toBeUndefined();
    expect(findOverflowLink({ data: { ...envelope, download_link: 'https://evil.example/f' } })).toBeUndefined();
    expect(findOverflowLink({ data: { ...envelope, download_link: 'http://sfs.monid.ai/tok' } })).toBeUndefined();
    expect(findOverflowLink({ data: { ...envelope, download_link: 'https://sfs.monid.ai.evil.example/t' } })).toBeUndefined();
    // Not the strict shape.
    expect(findOverflowLink({ data: envelope, other: 1 })).toBeUndefined();
    expect(findOverflowLink({ data: { ...envelope, extra: 1 } })).toBeUndefined();
    expect(findOverflowLink({ data: { ...envelope, link_expires_at: 'soon' } })).toBeUndefined();
    expect(findOverflowLink({ data: { ...envelope, file_expires_at: 'later' } })).toBeUndefined();
    // Retention lapsed: nothing to download.
    expect(findOverflowLink({ data: { expired: true, file_expired_at: envelope.file_expires_at, message: 'm' } })).toBeUndefined();
    expect(findOverflowLink({ items: [1] })).toBeUndefined();
    expect(findOverflowLink(undefined)).toBeUndefined();
  });
});

describe('writeRunOutput downloads an overflowed body', () => {
  const realFetch = globalThis.fetch;
  const origLog = console.log;
  let calls: string[] = [];
  let lines: string[] = [];

  function stubFetch(respond: () => Response): void {
    calls = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return respond();
    }) as typeof fetch;
  }
  function captureLog(): void {
    lines = [];
    console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  }
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.log = origLog;
    process.exitCode = 0;
  });

  const body = JSON.stringify({ oracles: Array.from({ length: 1000 }, (_, i) => ({ i })) });

  it('writes the fetched body under data or file, leaving no partial file', async () => {
    for (const key of ['data', 'file']) {
      stubFetch(() => new Response(body));
      captureLog();
      const path = join(dir, `big-${key}.json`);
      await writeRunOutput(makeRun({ output: { [key]: envelope } }), path);
      expect(calls).toEqual([envelope.download_link]);
      expect(readFileSync(path, 'utf-8')).toBe(body);
      expect(tempFilesOf(path)).toEqual([]);
      expect(lines.join('\n')).toContain(`Output written to ${path}`);
      expect(process.exitCode ?? 0).toBe(0);
    }
  });

  it('never fetches look-alikes, provider-hosted URLs or expired entries', async () => {
    stubFetch(() => new Response(body));
    const outputs = [
      { id: 'cgt', content: { video_url: 'https://cdn/out.mp4' } },
      { size: '1024x640', image: { ...envelope, content_type: 'image/png', download_link: 'https://evil.example/f' } },
      { data: { download_link: 'https://x.example/f' } },
      { data: { expired: true, file_expired_at: envelope.file_expires_at, message: 'm' } },
    ];
    for (const [n, output] of outputs.entries()) {
      const path = join(dir, `json-${n}.json`);
      await writeRunOutput(makeRun({ output }), path, true);
      expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual(output);
    }
    expect(calls).toEqual([]);
  });

  it('keeps the link and exits 1 when the download fails (human mode)', async () => {
    stubFetch(() => new Response('link not found or expired', { status: 404 }));
    captureLog();
    const path = join(dir, 'failed.json');
    await writeRunOutput(makeRun({ output: { data: envelope } }), path);
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ data: envelope });
    expect(tempFilesOf(path)).toEqual([]);
    expect(lines.join('\n')).toContain("Couldn't download the response body (HTTP 404)");
    expect(lines.join('\n')).not.toContain('Output written');
    expect(process.exitCode).toBe(1);
  });

  it('reports a failed download as outputError in json mode', async () => {
    stubFetch(() => {
      throw new Error('network down');
    });
    const path = join(dir, 'failed-json.json');
    const run = makeRun({ output: { data: envelope } });
    const saved = await writeRunOutputJson(run, path);
    expect('outputError' in saved && saved.outputError.message).toContain('network down');
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ data: envelope });
    expect(process.exitCode).toBe(1);
  });
});

describe('files in the output', () => {
  const realFetch = globalThis.fetch;
  const origLog = console.log;
  let calls: string[] = [];
  let lines: string[] = [];
  const audio = { ...envelope, download_link: 'https://sfs.monid.ai/audio?e=1', content_type: 'audio/mpeg' };
  const image = { ...envelope, download_link: 'https://sfs.monid.ai/image?e=1', content_type: 'image/png' };

  function stubFetch(respond: (url: string) => Response): void {
    calls = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return respond(String(input));
    }) as typeof fetch;
  }
  function captureLog(): void {
    lines = [];
    console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  }
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.log = origLog;
    process.exitCode = 0;
  });

  it('finds envelopes next to other fields, but not the overflow body', () => {
    expect(findOutputFiles({ text: 'hi', audio, image }).map((f) => [f.key, f.contentType])).toEqual([
      ['audio', 'audio/mpeg'],
      ['image', 'image/png'],
    ]);
    // A lone envelope is the whole body: -o downloads it into the file itself.
    expect(findOutputFiles({ data: envelope })).toEqual([]);
    expect(findOutputFiles({ audio })).toEqual([]);
    expect(findOutputFiles({ items: [1] })).toEqual([]);
  });

  it('names a file after -o, the field and its type', () => {
    expect(outputFilePath(join('d', 'out.json'), 'audio', 'audio/mpeg')).toBe(join('d', 'out.audio.mp3'));
    expect(outputFilePath('out', 'document', 'text/markdown; charset=utf-8')).toBe('out.document.md');
    expect(outputFilePath('out.json', '../x', 'application/x-unknown')).toBe('out.___x.bin');
    expect(outputFilePath('out.json', 'audio', 'constructor')).toBe('out.audio.bin');
    expect(outputFilePath('out.json', 'audio', '__proto__')).toBe('out.audio.bin');
  });

  it('saves each file next to the body, which stays exactly as sent (human mode)', async () => {
    stubFetch((url) => new Response(url.includes('audio') ? 'MP3' : 'PNG'));
    captureLog();
    const path = join(dir, 'speech.json');
    const output = { duration: 3, audio, image };
    await writeRunOutput(makeRun({ output }), path);
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual(output);
    expect(readFileSync(join(dir, 'speech.audio.mp3'), 'utf-8')).toBe('MP3');
    expect(readFileSync(join(dir, 'speech.image.png'), 'utf-8')).toBe('PNG');
    expect(tempFilesOf(join(dir, 'speech.audio.mp3'))).toEqual([]);
    expect(lines.join('\n')).toContain(`Saved audio to ${join(dir, 'speech.audio.mp3')}`);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('names the saved files in --json', async () => {
    stubFetch(() => new Response('MP3'));
    const path = join(dir, 'speech-json.json');
    const saved = await writeRunOutputJson(makeRun({ output: { duration: 3, audio } }), path);
    expect(saved).toMatchObject({ outputFile: path, outputFiles: { audio: join(dir, 'speech-json.audio.mp3') } });
    expect('output' in saved).toBe(false);
  });

  it('skips a file over the size cap without failing, keeping its link', async () => {
    stubFetch(() => new Response('x', { headers: { 'content-length': String(MAX_OUTPUT_FILE_BYTES + 1) } }));
    captureLog();
    const path = join(dir, 'huge.json');
    await writeRunOutput(makeRun({ output: { duration: 3, audio } }), path);
    expect(existsSync(join(dir, 'huge.audio.mp3'))).toBe(false);
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ duration: 3, audio });
    expect(lines.join('\n')).toContain("Didn't save audio (100 MB, over the 100 MB limit)");
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('never saves a file over the --save file, and numbers names that differ only in case', async () => {
    stubFetch((url) => new Response(url));
    const path = join(dir, 'clash.json');
    const keep = join(dir, 'clash.audio.mp3');
    const Audio = { ...audio, download_link: 'https://sfs.monid.ai/AUDIO?e=1' };
    const saved = await writeRunOutputJson(makeRun({ output: { duration: 3, audio, Audio } }), path, [keep]);
    expect(saved).toMatchObject({
      outputFiles: { audio: join(dir, 'clash.audio-2.mp3'), Audio: join(dir, 'clash.Audio-3.mp3') },
    });
    expect(existsSync(keep)).toBe(false);
    expect(readFileSync(join(dir, 'clash.Audio-3.mp3'), 'utf-8')).toBe(Audio.download_link);
  });

  it('records a field named __proto__', async () => {
    stubFetch(() => new Response('MP3'));
    const path = join(dir, 'proto.json');
    const output = JSON.parse(`{"duration": 3, "__proto__": ${JSON.stringify(audio)}}`);
    const saved = await writeRunOutputJson(makeRun({ output }), path);
    const files = 'outputFiles' in saved ? saved.outputFiles : undefined;
    expect(Object.entries(files ?? {})).toEqual([['__proto__', join(dir, 'proto.__proto__.mp3')]]);
  });

  it('reports a failed file download in --json without failing the command', async () => {
    stubFetch(() => new Response('gone', { status: 404 }));
    const path = join(dir, 'gone.json');
    const saved = await writeRunOutputJson(makeRun({ output: { duration: 3, audio } }), path);
    expect(saved).toMatchObject({ outputFile: path, outputFilesSkipped: { audio: 'HTTP 404' } });
    expect('outputFiles' in saved).toBe(false);
    expect(process.exitCode ?? 0).toBe(0);
  });
});

describe('resolveOutputSource', () => {
  it('prefers provider data, then the error body, then stored output', () => {
    const data = { a: 1 };
    const error = { b: 2 };
    const output = { c: 3 };
    expect(resolveOutputSource({ providerResponse: { httpStatus: 200, data, error }, output }))
      .toEqual({ field: 'data', body: data });
    expect(resolveOutputSource({ providerResponse: { httpStatus: 500, error }, output }))
      .toEqual({ field: 'error', body: error });
    expect(resolveOutputSource({ providerResponse: { httpStatus: 200 }, output }))
      .toEqual({ field: 'output', body: output });
    expect(resolveOutputSource({ providerResponse: { httpStatus: 200 }, output: null })).toBeUndefined();
  });
});

describe('writeRunOutputJson after a successful write', () => {
  it('drops a legacy providerResponse.data body and keeps the rest', async () => {
    const path = join(dir, 'legacy.json');
    const output = { other: true };
    const run = makeRun({ output, providerResponse: { httpStatus: 200, data: { items: [1] } } });
    const saved = await writeRunOutputJson(run, path);
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ items: [1] });
    const { providerResponse: _pr, ...rest } = run;
    expect(saved).toEqual({ ...rest, output, providerResponse: { httpStatus: 200 }, outputFile: path });
  });
});

describe('formatRunDetail with an overflowed body', () => {
  function capture(run: RunDetailResponse, outputPath?: string): string {
    const spy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      formatRunDetail(run, { outputFile: outputPath });
      return spy.mock.calls.map((c) => c.join(' ')).join('\n');
    } finally {
      spy.mockRestore();
    }
  }

  it('says the Output is a link to the body and how to save it', () => {
    const out = capture(makeRun({ runId: '01ABC', output: { data: envelope } }));
    expect(out).toContain('too large to return inline');
    expect(out).toContain(envelope.link_expires_at);
    expect(out).toContain('monid runs get -r 01ABC -o out.json');
  });

  it('stays quiet when -o is downloading the body', () => {
    const out = capture(makeRun({ output: { data: envelope } }), 'out.json');
    expect(out).not.toContain('too large to return inline');
  });

  it('stays quiet for an inline body and for files next to other fields', () => {
    expect(capture(makeRun({ output: { items: [1] } }))).not.toContain('too large');
    const image = { size: '1x1', image: { ...envelope, content_type: 'image/png' } };
    expect(capture(makeRun({ output: image }))).not.toContain('too large');
  });
});
