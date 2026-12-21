import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJsonArg, readJsonInputFile } from '../../src/utils/input-file.js';

const dir = mkdtempSync(join(tmpdir(), 'monid-input-file-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, bytes: Buffer | string): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

describe('readJsonInputFile', () => {
  it('reads plain UTF-8 JSON', () => {
    expect(readJsonInputFile(file('plain.json', '{"q":"a"}'))).toEqual({ q: 'a' });
  });

  it('ignores a leading UTF-8 BOM (PowerShell 5.1 Set-Content -Encoding UTF8)', () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"q":"é"}')]);
    expect(readJsonInputFile(file('bom.json', bytes))).toEqual({ q: 'é' });
  });

  it('names UTF-16 as the problem instead of a bare parse failure', () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"q":"a"}', 'utf16le')]);
    expect(() => readJsonInputFile(file('utf16.json', bytes))).toThrow(/UTF-16/);
  });

  it('says the file is not valid JSON and mentions encoding', () => {
    expect(() => readJsonInputFile(file('bad.json', '{nope'))).toThrow(/not valid JSON.*UTF-8/);
  });

  it('says the file could not be read when it is missing', () => {
    expect(() => readJsonInputFile(join(dir, 'missing.json'))).toThrow(/Failed to read input file/);
  });
});

describe('parseJsonArg', () => {
  it('parses inline JSON and ignores a leading BOM', () => {
    expect(parseJsonArg('\ufeff{"q":"a"}', '--query')).toEqual({ q: 'a' });
  });

  it('accepts a trailing CRLF outside string values', () => {
    expect(parseJsonArg('{"q":"a"}\r\n', '-i')).toEqual({ q: 'a' });
  });

  it('points at quotes stripped by the shell', () => {
    expect(() => parseJsonArg('{q: ai}', '--query')).toThrow(/--query.*no double quotes.*\{q: ai\}.*PowerShell/);
  });

  it('names a raw carriage return inside a string and where it is', () => {
    expect(() => parseJsonArg('{"pageId":"1\r"}', '--query')).toThrow(/carriage return.*position 12/);
  });

  it('keeps the parser message for quote-free arrays that need no quotes', () => {
    for (const v of ['[true,]', '[null,]', '[1e5,]']) {
      expect(() => parseJsonArg(v, '--query')).toThrow(/Invalid JSON for --query/);
      expect(() => parseJsonArg(v, '--query')).not.toThrow(/no double quotes/);
    }
  });

  it('points a file path at the matching file flag', () => {
    const path = file('query body.json', '{}');
    expect(() => parseJsonArg(path, '--path')).toThrow(`--path-file '${path}'`);
    // An apostrophe gets double quotes: PowerShell can't run 'O'\''Brien'.
    const apostrophe = file("o'brien.json", '{}');
    expect(() => parseJsonArg(apostrophe, '--query')).toThrow(`--query-file "${apostrophe}"`);
    expect(() => parseJsonArg('missing.json', '-i')).toThrow(/-i takes a JSON string.*-f <path>/);
  });

  // Bash quoting only; on Windows a backslash in a name is a path separator.
  it.skipIf(process.platform === 'win32')('keeps single quotes for a name with a backslash pair', () => {
    // Bash turns \\ into \ inside double quotes, so this name can't use them.
    const pair = file("o'brien\\\\q.json", '{}');
    expect(() => parseJsonArg(pair, '--query')).toThrow(`--query-file '${pair.replace(/'/g, "'\\''")}'`);
  });

  it('keeps the parser message for other errors', () => {
    expect(() => parseJsonArg('{"a":1', '--path')).toThrow(/Invalid JSON for --path: .+/);
  });
});

describe('readJsonInputFile diagnostics', () => {
  it('names a raw carriage return inside a string value', () => {
    expect(() => readJsonInputFile(file('cr.json', '{"q":"a\r"}'))).toThrow(/not valid JSON.*carriage return/);
  });

  it('does not blame the shell for a file without double quotes', () => {
    const path = file('js.json', '{limit: 10}');
    expect(() => readJsonInputFile(path)).toThrow(/not valid JSON/);
    expect(() => readJsonInputFile(path)).not.toThrow(/shell/);
  });
});
