import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const skill = readFileSync(
  fileURLToPath(new URL('../skill-src/monid/SKILL.md', import.meta.url)),
  'utf-8',
);

describe('SKILL.md Windows PowerShell guidance', () => {
  const start = skill.indexOf('on Windows PowerShell**');
  const section = start === -1 ? '' : skill.slice(start, skill.indexOf('\n\n**', start + 1) + 2000);

  it('has a troubleshooting entry for the Invalid JSON errors', () => {
    expect(skill).toContain('`Invalid JSON for -i` / `Invalid JSON for --query` / `No arguments allowed` on Windows PowerShell');
  });

  it('points body, query and path input at -f, --query-file and --path-file and warns about UTF-16', () => {
    expect(section).toContain('-f body.json --query-file query.json --path-file path.json');
    expect(section).toContain('UTF-16');
  });

  it('shows backslash-escaped quotes as the inline alternative', () => {
    expect(section).toContain(String.raw`--query '{\"limit\": 10}'`);
  });

  it('says PowerShell 7.3+ takes plain JSON only through the monid.ps1 shim, not monid.cmd', () => {
    expect(section).toContain('`monid.ps1` shim');
    expect(section).toContain('only `monid.cmd` is installed');
  });

  it('says how to read -o files with non-ASCII text in PowerShell 5.1', () => {
    expect(section).toContain('Get-Content -Encoding UTF8');
  });

  it('points Flow 4 at the troubleshooting entry', () => {
    expect(skill).toMatch(/On Windows PowerShell 5\.1, prefer `-f`, `--query-file` and `--path-file` over `-i`, `--query` and `--path`/);
  });
});
