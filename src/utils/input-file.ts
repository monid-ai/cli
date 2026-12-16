import { readFileSync } from 'node:fs';

/** Drop a leading UTF-8 byte order mark, which JSON.parse rejects. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

const CONTROL_NAMES: Record<number, string> = {
  0x09: 'tab (\\t)',
  0x0a: 'line feed (\\n)',
  0x0d: 'carriage return (\\r)',
};

/**
 * Find a raw control character inside a JSON string literal, which JSON
 * forbids. A trailing `\r` from a Windows line ending pasted into a value is
 * the usual cause. Returns undefined when there is none.
 */
function controlCharInString(text: string): { index: number; name: string } | undefined {
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++; // skip the escaped character
      else if (c === 0x22) inString = false;
      else if (c < 0x20) {
        const name = CONTROL_NAMES[c] ?? `control character U+${c.toString(16).toUpperCase().padStart(4, '0')}`;
        return { index: i, name };
      }
    } else if (c === 0x22) {
      inString = true;
    }
  }
  return undefined;
}

/**
 * Explain why `text` is not valid JSON: a raw control character such as a
 * carriage return inside a string value, otherwise the parser's message.
 */
export function describeJsonError(text: string, err: unknown): string {
  const ctrl = controlCharInString(text);
  if (ctrl) {
    return `a string value contains a raw ${ctrl.name} at position ${ctrl.index}; remove it or escape it`;
  }
  return (err as Error).message;
}

/**
 * An unquoted word that JSON would need quotes for: not `true`, `false`,
 * `null` or the exponent of a number such as `1e5`.
 */
function hasBareWord(text: string): boolean {
  return (text.match(/(?<![\w.])[A-Za-z_]\w*/g) ?? []).some((w) => !['true', 'false', 'null'].includes(w));
}

/**
 * A command-line value that looks like JSON whose double quotes a shell
 * removed (Windows PowerShell 5.1 does this). Only for inline flags: a shell
 * never touches the contents of a file.
 */
function strippedQuotesHint(text: string): string | undefined {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed) || trimmed.includes('"') || !hasBareWord(trimmed)) return undefined;
  return (
    `it has no double quotes (received: ${preview(trimmed)}). Your shell probably removed them: ` +
    'Windows PowerShell 5.1 strips inner double quotes from arguments. ' +
    'Pass the JSON from a file instead (-f, --query-file, --path-file), or escape each inner quote as \\"'
  );
}

function preview(text: string): string {
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

/**
 * Parse an inline JSON flag value (`-i`, `--query`, `--path`). A leading BOM
 * is ignored; errors name the flag and say what is wrong.
 */
export function parseJsonArg(raw: string, flag: string): Record<string, unknown> {
  const text = stripBom(raw);
  try {
    return JSON.parse(text);
  } catch (err) {
    const reason = strippedQuotesHint(text) ?? describeJsonError(text, err);
    throw new Error(
      `Invalid JSON for ${flag}: ${reason}. ` +
        `Expected ${flag} '{"key": "value"}'.`,
    );
  }
}

/**
 * Read a JSON value from a file. Windows PowerShell 5.1 writes a UTF-8 BOM with
 * `Set-Content -Encoding UTF8`, so a leading BOM is ignored. Errors say whether
 * the file could not be read or is not valid JSON, and hint at the encoding.
 */
export function readJsonInputFile(path: string): Record<string, unknown> {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (err) {
    throw new Error(`Failed to read input file: ${path} (${(err as Error).message})`);
  }
  // UTF-16 (PowerShell's default for `>` and Out-File) starts with FF FE or FE FF.
  if ((raw[0] === 0xff && raw[1] === 0xfe) || (raw[0] === 0xfe && raw[1] === 0xff)) {
    throw new Error(
      `Input file is UTF-16 encoded, not UTF-8: ${path}. Save it as UTF-8 ` +
        '(in PowerShell: Set-Content -Encoding utf8, or Out-File -Encoding utf8).',
    );
  }
  const text = stripBom(raw.toString('utf-8'));
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Input file is not valid JSON: ${path} (${describeJsonError(text, err)}). ` +
        'The file must be UTF-8 encoded JSON.',
    );
  }
}
