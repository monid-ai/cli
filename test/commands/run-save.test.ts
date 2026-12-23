import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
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

/** What the stubbed network answers, keyed by `METHOD /path` (or a download URL); an Error is thrown like a dropped connection. */
let replies: Record<string, { status: number; body: unknown; headers?: Record<string, string> } | Error>;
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
    if (reply instanceof Error) throw reply;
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
        expect(readdirSync(dir).sort()).toEqual(['monid', basename(savePath)]); // no temp file left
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

  it.skipIf(process.platform === 'win32')('keeps an owner-only file owner-only when saving over it', async () => {
    writeFileSync(savePath, '{"stale": true}');
    chmodSync(savePath, 0o600);
    replies['POST /v1/run'] = { status: 200, body: completed(200) };
    const umask = process.umask(0o022); // the usual default, which left a new file 0644
    try {
      await monid([...RUN, '--save', savePath]);
    } finally {
      process.umask(umask);
    }

    expect(readFileSync(savePath, 'utf-8')).toBe(JSON.stringify(completed(200), null, 2));
    expect(statSync(savePath).mode & 0o777).toBe(0o600);
  });
});

describe('monid run --save records the input it sent', () => {
  // POST /v1/run answers without the run's input; only GET /v1/runs/:id has it.
  const sent = { body: { email: 'a@b.co' }, queryParams: { fast: true } };
  const INPUT = ['-i', JSON.stringify(sent.body), '--query', JSON.stringify(sent.queryParams)];
  const accepted = {
    runId: RUN_ID,
    provider: 'contactout',
    endpoint: '/v1/email/verify',
    status: 'READY',
    price: { type: 'PER_CALL', amount: 0.01 },
    createdAt: '2026-10-15T05:25:47.649Z',
  };
  /** `doc` with `input` right after `endpoint`, where the run detail has it. */
  const withInput = ({ runId, provider, endpoint, ...rest }: Record<string, unknown>, input: unknown) =>
    ({ runId, provider, endpoint, input, ...rest });

  const cases = [
    { name: 'a sync run', status: 200, body: completed(200) },
    { name: 'a provider 4xx', status: 403, body: completed(403) },
    { name: 'an async run accepted without --wait', status: 202, body: accepted },
  ];

  for (const { name, status, body } of cases) {
    for (const json of [false, true]) {
      it(`saves ${name} with its input${json ? ' (JSON mode)' : ''}`, async () => {
        replies['POST /v1/run'] = { status, body };
        const mode = json ? ['-j'] : [];

        const plain = await monid([...RUN, ...INPUT, ...mode]);
        const withSave = await monid([...RUN, ...INPUT, '--save', savePath, ...mode]);

        expect(JSON.parse(readFileSync(savePath, 'utf-8'))).toEqual(withInput(body, sent));
        expect(Object.keys(JSON.parse(readFileSync(savePath, 'utf-8')))[3]).toBe('input');
        // stdout stays the run as the API sent it.
        expect(withSave).toBe(plain);
        if (json) expect(withoutNotes(withSave)).toEqual(body);
      });
    }
  }

  it('keeps the input the API returned after --wait', async () => {
    const stored = { body: { email: 'a@b.co' } }; // as stored, e.g. secrets redacted
    replies['POST /v1/run'] = { status: 202, body: accepted };
    replies[`GET /v1/runs/${RUN_ID}`] = { status: 200, body: completed(200, { input: stored }) };

    await monid([...RUN, ...INPUT, '-w', '--save', savePath, '-j']);

    expect(JSON.parse(readFileSync(savePath, 'utf-8'))).toEqual(completed(200, { input: stored }));
  });

  it('adds no input when none was sent', async () => {
    replies['POST /v1/run'] = { status: 200, body: completed(200) };

    await monid([...RUN, '--save', savePath, '-j']);

    expect(readFileSync(savePath, 'utf-8')).toBe(JSON.stringify(completed(200), null, 2));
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

  it("keeps the run when --save is the name of -o's download temp file", async () => {
    const outputPath = join(dir, 'body.json');
    const savePart = `${outputPath}.part`;
    const body = completed(200, { output: { data: envelope } });
    const downloaded = JSON.stringify({ rows: [1, 2, 3] });
    replies['POST /v1/run'] = { status: 200, body };
    replies[envelope.download_link] = { status: 200, body: downloaded };

    await monid([...RUN, '--save', savePart, '-o', outputPath, '-j']);

    expect(readFileSync(savePart, 'utf-8')).toBe(JSON.stringify(body, null, 2));
    expect(readFileSync(outputPath, 'utf-8')).toBe(downloaded);
    expect(readdirSync(dir).sort()).toEqual(['body.json', 'body.json.part', 'monid']); // no temp file left
    expect(process.exitCode).toBe(0);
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

  it('reports a failed rename in both modes and leaves no temp file', async () => {
    mkdirSync(savePath); // the temp file is written, then renaming it onto a directory fails
    replies['POST /v1/run'] = { status: 200, body: completed(200) };
    const renameError = 'EISDIR: illegal operation on a directory, rename ';

    const out = JSON.parse(await monid([...RUN, '--save', savePath, '-j']));

    expect(out.runId).toBe(RUN_ID);
    expect(out.saveError.path).toBe(savePath);
    expect(out.saveError.message).toStartWith(renameError);
    expect(out.saveError.message).toEndWith(` -> '${savePath}'`);
    expect(process.exitCode).toBe(1);

    const human = await monid([...RUN, '--save', savePath]);

    expect(human).toContain(`Couldn't write the --save file ${savePath} (${renameError}`);
    expect(human).toContain(` -> '${savePath}').`);
    expect(process.exitCode).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(['monid', basename(savePath)]);
  });
});

describe('a failed call writes its error to --save', () => {
  // The API's 429 envelope, as the client tests send it.
  const rateLimited = {
    status: 429,
    body: { code: 429, message: 'Rate limited. Retry after 37s.', errorCode: 'RATE_LIMITED' },
    headers: { 'Retry-After': '37' },
  };
  const rateLimitedDoc = {
    error: {
      code: 'RATE_LIMITED',
      message: 'Rate limited on contactout /v1/email/verify. Retry after 37s.',
      retryAfterSeconds: 37,
      rateLimit: { on: 'contactout /v1/email/verify' },
    },
  };

  it('saves the same { error } document --json prints', async () => {
    replies['POST /v1/run'] = rateLimited;

    const out = await monid([...RUN, '--save', savePath, '-j']);

    expect(readFileSync(savePath, 'utf-8')).toBe(out);
    expect(JSON.parse(out)).toEqual(rateLimitedDoc);
    expect(process.exitCode).toBe(1);
  });

  it('saves it in human mode too', async () => {
    replies['POST /v1/run'] = rateLimited;

    const out = await monid([...RUN, '--save', savePath]);

    expect(JSON.parse(readFileSync(savePath, 'utf-8'))).toEqual(rateLimitedDoc);
    expect(out).toBe(''); // the error itself goes to stderr, as without --save
    expect(process.exitCode).toBe(1);
  });

  const failures = [
    {
      name: 'a dropped connection after the run request was sent',
      args: RUN,
      setup: () => { replies['POST /v1/run'] = new TypeError('fetch failed'); },
      error: { code: 'NETWORK_ERROR' },
    },
    {
      name: 'runs get of an unknown run',
      args: ['runs', 'get', '-r', 'run-unknown'],
      setup: () => { replies['GET /v1/runs/run-unknown'] = { status: 404, body: { code: 404, message: 'Run not found' } }; },
      error: { code: 'NOT_FOUND' },
    },
    {
      name: 'input the CLI rejects before any request',
      args: [...RUN, '-i', '{not json'],
      setup: () => {},
      error: { code: 'UNKNOWN' },
    },
  ];

  for (const { name, args, setup, error } of failures) {
    it(`replaces an earlier call's run with ${name}`, async () => {
      replies['POST /v1/run'] = { status: 200, body: completed(200) };
      await monid([...RUN, '--save', savePath]);
      expect(JSON.parse(readFileSync(savePath, 'utf-8')).runId).toBe(RUN_ID);

      setup();
      const out = await monid([...args, '--save', savePath, '-j']);

      expect(readFileSync(savePath, 'utf-8')).toBe(out);
      expect(JSON.parse(out).error).toMatchObject(error);
      expect(process.exitCode).toBe(1);
    });
  }

  // A --wait that runs out is not a failure: the run is still going. --save
  // records the last run document the poll got, without the pending fields.
  const stillRunning = { ...completed(200), status: 'RUNNING', providerResponse: undefined };
  for (const { name, args } of [
    { name: 'run -w', args: [...RUN, '-w', '1'] },
    { name: 'runs get -w', args: ['runs', 'get', '-r', RUN_ID, '-w', '1'] },
  ]) {
    for (const json of [false, true]) {
      it(`${name}: a wait that runs out saves the still-running run${json ? ' (JSON mode)' : ''}`, async () => {
        replies['POST /v1/run'] = { status: 202, body: stillRunning };
        replies[`GET /v1/runs/${RUN_ID}`] = { status: 200, body: stillRunning };

        const out = await monid([...args, '--save', savePath, ...(json ? ['-j'] : [])]);

        expect(readFileSync(savePath, 'utf-8')).toBe(JSON.stringify(stillRunning, null, 2));
        if (json) expect(JSON.parse(out).pending).toBe(true);
        expect(process.exitCode ?? 0).toBe(0);
      });
    }
  }

  const finished = completed(200, { output: { email: 'a@b.co' } });
  // A run still going can already carry provider data (the shape the -o suite covers).
  const running = { ...completed(200), status: 'RUNNING', providerResponse: { httpStatus: 200, data: { email: 'a@b.co' } } };
  for (const { name, args, body } of [
    { name: 'run', args: RUN, body: finished },
    { name: 'run without --wait', args: RUN, body: running },
    { name: 'runs get', args: ['runs', 'get', '-r', RUN_ID], body: finished },
  ]) {
    it(`${name}: a failed -o write in human mode leaves the saved run in place`, async () => {
      replies['POST /v1/run'] = { status: 200, body };
      replies[`GET /v1/runs/${RUN_ID}`] = { status: 200, body };

      await monid([...args, '-o', join(dir, 'missing', 'body.json'), '--save', savePath]);

      expect(process.exitCode).toBe(1); // -o's own failure, unchanged
      expect(readFileSync(savePath, 'utf-8')).toBe(JSON.stringify(body, null, 2));
    });
  }

  it('reports a failed error write as saveError next to the error (JSON mode)', async () => {
    replies['POST /v1/run'] = rateLimited;
    const missingPath = join(dir, 'missing', 'run.json');

    const out = JSON.parse(await monid([...RUN, '--save', missingPath, '-j']));

    expect(out.error).toEqual(rateLimitedDoc.error);
    expect(out.saveError.path).toBe(missingPath);
    expect(out.saveError.message).toContain('ENOENT');
    expect(process.exitCode).toBe(1);
  });

  it('prints one warning for a failed error write (human mode)', async () => {
    replies['POST /v1/run'] = rateLimited;
    const missingPath = join(dir, 'missing', 'run.json');

    const out = await monid([...RUN, '--save', missingPath]);

    expect(out.split('\n')).toHaveLength(1);
    expect(out).toContain(`Couldn't write the --save file ${missingPath} (ENOENT`);
    expect(process.exitCode).toBe(1);
  });
});
