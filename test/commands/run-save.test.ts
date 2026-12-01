import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from '@cliffy/command';
import { runCommand } from '../../src/commands/run.js';
import { runsCommand } from '../../src/commands/runs/index.js';
import { stopSpinner } from '../../src/output/spinner.js';

const cli = new Command().name('monid').throwErrors()
  .command('run', runCommand)
  .command('runs', runsCommand);
const savedConfigHome = process.env.XDG_CONFIG_HOME;
const realFetch = globalThis.fetch;
let dir: string;
let savePath: string;
let logs: Mock<typeof console.log>;

/** What the stubbed network answers, keyed by `METHOD /path` (or a download URL). */
let replies: Record<string, { status: number; body: unknown; headers?: Record<string, string> }>;
/** Every request the command made, in order, keyed like `replies`. */
let requests: string[];

const RUN_ID = '01M4Z0C45J63GV8C76P6YJRFTK';
const RUN = ['run', '-p', 'contactout', '-e', '/v1/email/verify'];

// Shape of the API's sync COMPLETED body (prod run 01M4Z0C45J63GV8C76P6YJRFTK),
// with the hint it renders for a CLI caller. `output: null` is an empty result.
const completed = (httpStatus: number, extra: Record<string, unknown> = {}) => ({
  runId: RUN_ID,
  provider: 'contactout',
  endpoint: '/v1/email/verify',
  status: 'COMPLETED',
  output: null,
  providerResponse: { httpStatus },
  billing: { reportedCost: { currency: 'USD', value: 0, unit: 'MICRO_DOLLAR' } },
  createdAt: '2026-10-15T05:25:47.649Z',
  completedAt: '2026-10-15T05:25:48.178Z',
  hints: { 'retrieve the response later': `monid runs get -r ${RUN_ID}` },
  ...extra,
});

// The overflow envelope exactly as the service injects it into `output`.
const envelope = {
  download_link: 'https://sfs.monid.ai/tok?e=1',
  content_type: 'application/json',
  link_expires_at: '2026-11-09T13:00:00.000Z',
  file_expires_at: '2026-11-16T12:00:00.000Z',
};

/** Collect stdout exactly as console.log would separate each call. */
function stdout(): string {
  return logs.mock.calls.map((args) => args.join(' ')).join('\n');
}

/** Run the CLI and return what it printed to stdout; `process.exitCode` is this call's. */
async function monid(args: string[]): Promise<string> {
  logs.mockClear();
  process.exitCode = 0;
  await cli.parse(args);
  return stdout();
}

/** The `--json` stdout without the update note the CLI adds to it. */
function withoutNotes(out: string): unknown {
  const { notes, ...rest } = JSON.parse(out);
  expect(notes).toBeDefined(); // the note is on stdout; the saved file must not have it
  return rest;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'monid-command-save-'));
  savePath = join(dir, "saved run's document.json");
  process.env.XDG_CONFIG_HOME = dir;
  const configDir = join(dir, 'monid');
  mkdirSync(configDir);
  // A fresh check keeps the CLI off npm; a newer latest_version makes --json
  // add its update note, which the saved file must not carry.
  writeFileSync(join(configDir, 'config.yaml'),
    `active_key: test\nlast_update_check: "${new Date().toISOString()}"\nlatest_version: "99.0.0"\n`);
  writeFileSync(join(configDir, 'credentials.yaml'),
    'keys:\n  test:\n    key: test-key\n    prefix: test\n    added_at: "2026-10-26T00:00:00.000Z"\n');
  logs = spyOn(console, 'log').mockImplementation(() => {});
  spyOn(console, 'error').mockImplementation(() => {});
  spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`Unexpected process.exit(${code})`);
  });
  replies = {};
  requests = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = url.hostname.startsWith('sfs.') ? url.href : `${init?.method ?? 'GET'} ${url.pathname}`;
    requests.push(key);
    const reply = replies[key];
    if (!reply) throw new Error(`Unexpected request: ${key}`);
    const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    return new Response(body, { status: reply.status, headers: reply.headers });
  }) as typeof fetch;
});

afterEach(() => {
  stopSpinner();
  // A failed write or a refused run sets the exit code; keep it from failing the test run.
  process.exitCode = 0;
  mock.restore();
  globalThis.fetch = realFetch;
  if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedConfigHome;
  rmSync(dir, { recursive: true, force: true });
});

describe('monid run --save', () => {
  const cases = [
    { name: 'a sync 2xx with an empty provider result', status: 200, body: completed(200) },
    {
      name: 'a provider 4xx, keeping its httpStatus',
      status: 403,
      body: completed(403, {
        providerResponse: { httpStatus: 403, error: { message: "You're out of credits", status_code: 403 } },
        hints: { 'inspect the endpoint': 'monid inspect -p contactout -e /v1/email/verify' },
      }),
    },
    {
      // The API's 202 ack for an async endpoint, with the hint it renders for a CLI caller.
      name: 'an async run accepted without --wait',
      status: 202,
      body: {
        runId: RUN_ID,
        provider: 'contactout',
        endpoint: '/v1/email/verify',
        status: 'READY',
        price: { type: 'PER_CALL', amount: 0.01 },
        createdAt: '2026-10-15T05:25:47.649Z',
        hints: { 'poll the status and response': `monid runs get -r ${RUN_ID}` },
      },
    },
  ];

  for (const { name, status, body } of cases) {
    for (const json of [false, true]) {
      it(`saves ${name} as the API sent it${json ? ' (JSON mode)' : ''}`, async () => {
        replies['POST /v1/run'] = { status, body };
        const mode = json ? ['-j'] : [];

        const plain = await monid([...RUN, ...mode]);
        const exitCode = process.exitCode;
        const withSave = await monid([...RUN, '--save', savePath, ...mode]);

        expect(readFileSync(savePath, 'utf-8')).toBe(JSON.stringify(body, null, 2));
        expect(existsSync(`${savePath}.part`)).toBe(false);
        // The screen and the exit code (1 for the provider 4xx) are what they are without --save.
        expect(withSave).toBe(plain);
        expect(process.exitCode).toBe(exitCode);
        expect(exitCode).toBe(status === 403 ? 1 : 0);
        if (json) expect(withoutNotes(withSave)).toEqual(body);
        expect(requests).toEqual(['POST /v1/run', 'POST /v1/run']);
      });
    }
  }

  it('saves an overflowed response with its download link and downloads nothing', async () => {
    const body = completed(200, { output: { data: envelope } });
    replies['POST /v1/run'] = { status: 200, body };

    await monid([...RUN, '--save', savePath, '-j']);

    expect(readFileSync(savePath, 'utf-8')).toBe(JSON.stringify(body, null, 2));
    expect(requests).toEqual(['POST /v1/run']);
  });
});

describe('--save next to -o', () => {
  for (const json of [false, true]) {
    it(`writes both files, -o unchanged${json ? ' (JSON mode)' : ''}`, async () => {
      const outputPath = join(dir, 'body.json');
      const body = completed(200, { output: { email: 'a@b.co', status: 'valid' } });
      replies['POST /v1/run'] = { status: 200, body };
      const mode = json ? ['-j'] : [];

      const onlyO = await monid([...RUN, '-o', outputPath, ...mode]);
      const bodyFile = readFileSync(outputPath, 'utf-8');
      rmSync(outputPath);
      const both = await monid([...RUN, '-o', outputPath, '--save', savePath, ...mode]);

      expect(readFileSync(outputPath, 'utf-8')).toBe(bodyFile);
      expect(bodyFile).toBe(JSON.stringify(body.output, null, 2));
      expect(readFileSync(savePath, 'utf-8')).toBe(JSON.stringify(body, null, 2));
      expect(both).toBe(onlyO);
    });
  }

  it('-o downloads an overflowed body while --save keeps the link', async () => {
    const outputPath = join(dir, 'body.json');
    const body = completed(200, { output: { data: envelope } });
    const downloaded = JSON.stringify({ rows: [1, 2, 3] });
    replies['POST /v1/run'] = { status: 200, body };
    replies[envelope.download_link] = { status: 200, body: downloaded };

    await monid([...RUN, '-o', outputPath, '--save', savePath, '-j']);

    expect(readFileSync(outputPath, 'utf-8')).toBe(downloaded);
    expect(readFileSync(savePath, 'utf-8')).toBe(JSON.stringify(body, null, 2));
    expect(requests).toEqual(['POST /v1/run', envelope.download_link]);
  });
});

describe('monid runs get --save', () => {
  // A finished run as GET /v1/runs/:id returns it: input, caller and cost included.
  const detail = {
    runId: RUN_ID,
    caller: 'caller_1',
    provider: 'contactout',
    providerName: 'ContactOut',
    endpoint: '/v1/email/verify',
    status: 'COMPLETED',
    input: { body: { email: 'a@b.co' } },
    output: { email: 'a@b.co', status: 'valid' },
    providerResponse: { httpStatus: 200 },
    price: { type: 'PER_CALL', amount: 0.01 },
    cost: { value: 0.01, currency: 'USD' },
    createdAt: '2026-10-15T05:25:47.649Z',
    startedAt: '2026-10-15T05:25:47.700Z',
    completedAt: '2026-10-15T05:25:48.178Z',
    hints: { 'retrieve the response later': `monid runs get -r ${RUN_ID}` },
  };

  for (const json of [false, true]) {
    it(`saves the run document${json ? ' (JSON mode)' : ''}`, async () => {
      replies[`GET /v1/runs/${RUN_ID}`] = { status: 200, body: detail };
      const mode = json ? ['-j'] : [];

      const plain = await monid(['runs', 'get', '-r', RUN_ID, ...mode]);
      const withSave = await monid(['runs', 'get', '-r', RUN_ID, '--save', savePath, ...mode]);

      expect(readFileSync(savePath, 'utf-8')).toBe(JSON.stringify(detail, null, 2));
      expect(withSave).toBe(plain);
      if (json) expect(withoutNotes(withSave)).toEqual(detail);
    });
  }
});

describe('a --save file that cannot be written', () => {
  const commands = [
    { name: 'run', args: RUN },
    { name: 'runs get', args: ['runs', 'get', '-r', RUN_ID] },
  ];

  for (const { name, args } of commands) {
    it(`${name}: JSON stdout keeps the run and adds saveError, exit 1`, async () => {
      replies['POST /v1/run'] = { status: 200, body: completed(200) };
      replies[`GET /v1/runs/${RUN_ID}`] = { status: 200, body: completed(200) };
      const missingPath = join(dir, 'missing', 'run.json');

      const out = JSON.parse(await monid([...args, '--save', missingPath, '-j']));

      const { saveError, notes: _, ...rest } = out;
      expect(rest).toEqual(completed(200));
      expect(saveError.path).toBe(missingPath);
      expect(saveError.message).toContain('ENOENT');
      expect(process.exitCode).toBe(1);
      expect(existsSync(missingPath)).toBe(false);
    });

    it(`${name}: human mode prints one warning line, exit 1`, async () => {
      replies['POST /v1/run'] = { status: 200, body: completed(200) };
      replies[`GET /v1/runs/${RUN_ID}`] = { status: 200, body: completed(200) };
      const missingPath = join(dir, 'missing', 'run.json');

      const plain = await monid(args);
      const out = await monid([...args, '--save', missingPath]);

      const warning = `Couldn't write the --save file ${missingPath} (ENOENT`;
      expect(out.startsWith(plain)).toBe(true);
      expect(out.slice(plain.length).trim().split('\n')).toHaveLength(1);
      expect(out).toContain(warning);
      expect(process.exitCode).toBe(1);
    });
  }

  it('replaces a read-only file from an earlier call (write, then rename)', async () => {
    writeFileSync(savePath, '{"stale": true}');
    chmodSync(savePath, 0o444);
    replies['POST /v1/run'] = { status: 200, body: completed(200) };

    await monid([...RUN, '--save', savePath]);

    expect(readFileSync(savePath, 'utf-8')).toBe(JSON.stringify(completed(200), null, 2));
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('leaves no .part file when the rename fails', async () => {
    mkdirSync(savePath); // a directory where the file should go
    replies['POST /v1/run'] = { status: 200, body: completed(200) };

    const out = JSON.parse(await monid([...RUN, '--save', savePath, '-j']));

    expect(out.saveError.path).toBe(savePath);
    expect(existsSync(`${savePath}.part`)).toBe(false);
    expect(process.exitCode).toBe(1);
  });
});
