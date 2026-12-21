import { randomBytes } from 'node:crypto';
import { createWriteStream, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, extname, join, dirname, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import chalk from 'chalk';
import { WEB_BASE_URL } from '../config/constants.js';
import { renderTable } from './table.js';
import { statusBadge, healthBadge, price as formatPrice } from './colors.js';
import type {
  Alternative,
  BalanceResponse,
  ControlSnapshot,
  DiscoverResponse,
  DiscoverResult,
  EndpointByok,
  EndpointInput,
  EndpointMetrics,
  InspectResponse,
  NestedPrice,
  Price,
  PriceAmount,
  PriceVariant,
  PriceWhen,
  Resource,
  ResourceEvent,
  ResourceEventsResponse,
  ResourceExternalJoin,
  ResourceListResponse,
  ResourceReleaseResponse,
  ResourceWithExternal,
  RunControl,
  RunError,
  ProviderResponse,
  RunDetailResponse,
  RunRateLimit,
  RunsListResponse,
  TagsResponse,
  WhoamiResponse,
  PromoCodesListResponse,
  RedeemPromoCodeResponse,
  UsageProvider,
  UsageResponse,
} from '../api/types.js';
import { resourceStateBadge } from './colors.js';
import type { CredentialKey } from '../config/types.js';

// --- Discover ---

export function formatDiscoverResults(data: DiscoverResponse): void {
  if (data.results.length === 0) {
    console.log(chalk.gray('No results found.'));
    return;
  }

  // ONE `Health` column, not a status column plus a latency column. The two
  // facts answer the same question ("can I rely on this, and what will it
  // cost me in time?"), and splitting them spent ~20 chars of width to put a
  // gap between them. `Health` matches the section name `inspect` prints, so
  // the same concept reads under the same word on both surfaces.
  //
  // It sits at the end: it is narrow and often empty, so the ragged
  // whitespace stays on one edge instead of punching a hole through the
  // middle of the table.
  const headers = [
    'Provider',
    'Endpoint',
    'Price',
    'Description',
    'Health',
  ];
  const rows: string[][] = [];
  for (const r of data.results) {
    // A seated OFFER (free tier / promotion) says so before its
    // description, and its limits go on the next line — the web search
    // card's own chip + limits.
    //
    // The description WRAPS inside its column instead of being cut to the
    // column width: what an endpoint returns is usually in the second half
    // of the sentence, and a cut there forced one `inspect` per row just to
    // tell candidates apart. Only a runaway description is capped (at a word
    // boundary) so one row cannot flood the table.
    const description = truncate(
      r.label ? `[${r.label}] ${r.description}` : r.description,
      DESCRIPTION_MAX_CHARS,
    );
    rows.push([
      r.provider,
      r.endpoint,
      discoverPriceCell(r),
      r.label && r.limits ? `${description}\n${r.limits}` : description,
      formatHealthCell(r.metrics),
    ]);
    // The rest of its group, indented under it: same provider, input and
    // output — only price and limits differ.
    const alternatives = r.alternatives ?? [];
    alternatives.forEach((a, i) => {
      const branch = i === alternatives.length - 1 ? '└' : '├';
      rows.push([
        '',
        `  ${chalk.gray(branch)} ${a.endpoint}`,
        formatPriceCompact(a.price),
        alternativeText(a),
        '',
      ]);
    });
  }

  // The Description column WRAPS (never truncates) so an offer's limits
  // stay whole: "may answer 429" or "Through 2026-11-30" is what decides
  // whether it fits the task. Descriptions wrap the same way.
  renderTable(headers, rows, { columns: { 3: { maxWidth: DESCRIPTION_WIDTH } } });

  formatHints(withoutAlternativesHint(data.hints ?? data.usage));
}

/** The words of a BYOK Price cell in discover; the skill quotes them. */
export const BYOK_PRICE_LABEL = 'BYOK: vendor bills';
export const BYOK_FALLBACK_ON = 'fallback on';
export const BYOK_FALLBACK_OFF = 'fallback off';

/**
 * The Price cell of a discover result. On a result with `byok` the run uses
 * the workspace's own vendor credentials, so the price card is not what a
 * call costs: Monid charges nothing and the vendor bills the workspace. The
 * cell says so first, then the fallback setting; with fallback on, the price
 * card is what a fallback on Monid's key is estimated from. The page hint
 * `your own credentials`, printed under the table, says it in full.
 */
function discoverPriceCell(r: DiscoverResult): string {
  const price = formatPriceCompact(r.price);
  if (!r.byok) return price;
  return `${BYOK_PRICE_LABEL}\n${r.byok.fallback ? `${BYOK_FALLBACK_ON}: ${price}` : BYOK_FALLBACK_OFF}`;
}

/** Width of discover's Description column (cells wrap at this width). */
const DESCRIPTION_WIDTH = 60;

/**
 * Longest description discover prints before cutting it (at a word
 * boundary). Generous on purpose: a few wrapped lines are cheaper than an
 * `inspect` call per row; `inspect` / `--json` always have the full text.
 */
const DESCRIPTION_MAX_CHARS = 280;

/**
 * The API's top-level `results[].alternatives` hint points old CLIs at the
 * JSON field; the indented rows already show it, so the human table drops
 * it (`--json` keeps it).
 */
const ALTERNATIVES_HINT_KEY = 'results[].alternatives';

function withoutAlternativesHint(
  hints: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!hints || !(ALTERNATIVES_HINT_KEY in hints)) return hints;
  const { [ALTERNATIVES_HINT_KEY]: _dropped, ...rest } = hints;
  return rest;
}

/** Is this alternative an offer (free tier / promotion), not the regular price? */
function isOffer(a: Alternative): boolean {
  return a.tags.includes('free') || a.tags.includes('promotion');
}

/**
 * An alternative's terms: `[label] limits` for an offer, the bare label
 * ("Regular price") for the regular endpoint — the web card's chip vs
 * plain text.
 */
function alternativeText(a: Alternative): string {
  if (!isOffer(a)) return a.limits ? `${a.label} · ${a.limits}` : a.label;
  return a.limits ? `[${a.label}] ${a.limits}` : `[${a.label}]`;
}

// --- Tags ---

export function formatTags(data: TagsResponse): void {
  if (!data.tags?.length) {
    console.log(chalk.gray('No tags.'));
    return;
  }
  renderTable(
    ['Tag', 'Meaning'],
    data.tags.map((t) => [t.tag, t.description]),
  );
  console.log();
  console.log(
    chalk.gray('Filter discover with --tags <tag,...> / --exclude-tags <tag,...>.'),
  );
}

// --- Inspect ---

/**
 * Render a price gate (`when`) as `key=value, key=value`.
 *
 * The wire OMITS `when` on an ungated tier or cell — one that always applies
 * and is metered by its `selector` alone. `Object.entries(undefined)` throws,
 * so an ungated tier used to abort the whole `inspect` render; it now yields
 * an empty string and callers drop the clause.
 */
function formatPriceWhen(when: PriceWhen | undefined): string {
  return Object.entries(when ?? {})
    .map(([k, val]) => `${k}=${val}`)
    .join(', ');
}

export function formatInspectResult(data: InspectResponse): void {
  console.log();

  console.log(chalk.bold('Provider'));
  console.log(`  ${data.providerName} (${data.provider})`);
  console.log();

  console.log(chalk.bold('Endpoint'));
  console.log(`  ${data.endpoint}`);

  console.log();
  console.log(chalk.bold('Description'));
  console.log(`  ${data.description}`);

  if (data.summary) {
    console.log();
    console.log(chalk.bold('Summary'));
    console.log(`  ${data.summary}`);
  }

  console.log();
  console.log(chalk.bold('Pricing'));
  if (data.byok) formatInspectByok(data.byok);
  formatInspectPricing(data.price);

  formatInspectOffer(data);

  formatHealth(data.metrics);

  // Notes and Hints go above the schema: agents read inspect through `head`,
  // and hunterio /email-finder's schema pushed them to lines 71-74 (2026-12-01).
  if (data.notes?.length) {
    console.log();
    console.log(chalk.bold('Notes'));
    for (const note of data.notes) {
      console.log(`  - ${note}`);
    }
  }

  formatHints(data.hints ?? data.usage);

  if (data.input) {
    console.log();
    console.log(chalk.bold('Input'));
    formatStructuredInput(data.input);
  } else if (data.inputSchema) {
    console.log();
    console.log(chalk.bold('Input Schema'));
    console.log(JSON.stringify(data.inputSchema, null, 2));
  }

  if (data.docUrl) {
    console.log();
    console.log(chalk.bold('Documentation'));
    console.log(`  ${chalk.cyan(data.docUrl)}`);
  }

  console.log();
}

/**
 * The first lines of `Pricing` on an endpoint whose runs use the
 * workspace's own vendor credentials: the price card under them is not what
 * a call on them costs. The full text is the first entry of `Notes`.
 */
function formatInspectByok(byok: EndpointByok): void {
  console.log(
    "  BYOK: runs on your workspace's own credentials. Monid charges nothing for a call on them; the vendor bills your account.",
  );
  console.log(
    byok.fallback
      ? "  Fallback on: if the vendor refuses them, the call can be repeated on Monid's key. The price below applies only to that fallback (see Notes)."
      : "  Fallback off: if the vendor refuses them, the run ends with the vendor's answer. The price below is not charged.",
  );
}

/**
 * `Offer` (this endpoint IS a free tier / promotion: its label, limits,
 * regular endpoint and price) and `Alternatives` (the other members of its
 * group). Each line only when its field was sent; neither section without
 * data.
 */
function formatInspectOffer(data: InspectResponse): void {
  const offer = data.offer;
  if (offer) {
    console.log();
    console.log(chalk.bold('Offer'));
    console.log(`  ${offer.limits ? `${offer.label} — ${offer.limits}` : offer.label}`);
    if (offer.regularEndpoint) {
      console.log(`  ${chalk.gray('Regular endpoint:')} ${offer.regularEndpoint}`);
    }
    if (offer.listPrice) {
      console.log(`  ${chalk.gray('Regular price:')} ${formatPriceCompact(offer.listPrice)}`);
    }
  }

  const alternatives = data.alternatives ?? [];
  if (alternatives.length > 0) {
    console.log();
    console.log(chalk.bold('Alternatives'));
    const width = Math.max(...alternatives.map((a) => a.endpoint.length));
    for (const a of alternatives) {
      console.log(
        `  ${a.endpoint.padEnd(width)}  ${formatPriceCompact(a.price)}  ${alternativeText(a)}`,
      );
    }
  }
}

/** Render the Pricing body. A missing price (null/undefined) is tolerated. */
function formatInspectPricing(price: Price | null | undefined): void {
  if (!price) {
    console.log('  Not available.');
    return;
  }
  console.log(
    `  Type:   ${price.type}\n` +
    `  Amount: ${formatPriceCompact(price)}`,
  );
  const flatFee = amountValue(price.flatFee);
  if (flatFee) {
    console.log(`  Flat fee: $${flatFee}`);
  }
  if (price.type === 'PER_UNIT_MATRIX' && price.variants?.length) {
    console.log(`  Variants: ${price.variants.length} (price varies by input)`);
    for (const v of price.variants) {
      const gate = formatPriceWhen(v.when);
      const label = v.label ? ` ${chalk.gray(`(${v.label})`)}` : '';
      console.log(`    - ${gate ? `${gate}: ` : ''}${formatAmount(variantCell(v))}${label}`);
    }
  }
  if (price.type === 'TIERED') {
    // Always-on default + add-on tiers (SUMMED on top of it). A tier with
    // a `when` gate applies when the gate matches; an ungated tier always
    // applies and is metered by its `selector`.
    if (price.default) {
      console.log(`  Base:   ${formatAmount(price.default)} (always)`);
    }
    for (const t of price.tiers ?? []) {
      const gate = formatPriceWhen(t.when);
      console.log(
        `    + ${t.label}: ${formatAmount(t.price)}${gate ? ` when ${gate}` : ''}`,
      );
    }
  }

  if (price.notes?.length) {
    console.log('  Notes:');
    price.notes.forEach((n) => {
      console.log(`    - ${n}`);
    });
  }
}

// --- Endpoint Health ---

/**
 * Render the `Health` section of `inspect`.
 *
 * The section is skipped only when there is no `metrics` block at all —
 * absence means "no data", and inventing a reassuring default would misreport
 * an unmeasured endpoint as fine. Otherwise `Status:` always prints whatever
 * verdict the server sent, `unknown` included: on a detail view the reader has
 * asked about this one endpoint, so "we don't know" is an answer, and a
 * missing line would be indistinguishable from a rendering bug.
 *
 * `Run time:` is omitted without percentiles, and renders only the ones
 * actually present (`p50` and `p95` are independently optional). It is
 * independent of the verdict, so an `unknown`-but-timed endpoint still shows
 * its run time.
 *
 * Exported for tests.
 */
export function formatHealth(metrics: EndpointMetrics | undefined): void {
  if (!metrics) return;

  const status = healthBadge(metrics.status);
  const runTime = formatRunTime(metrics.runTimeMs);
  if (!status && !runTime) return;

  console.log();
  console.log(chalk.bold('Health'));
  if (status) console.log(`  Status:   ${status}`);
  if (runTime) console.log(`  Run time: ${runTime}`);
}

/**
 * "healthy 4.4s" — the single-cell health summary for the discover table.
 *
 * ONE fact per dimension: the verdict, plus the MEDIAN run time. The tail
 * (`p95`) is deliberately not here. Two durations in a scan column have to be
 * read positionally to tell median from tail, and getting that backwards
 * inverts the decision they inform (`--wait` vs fire-and-poll) — a labelled
 * two-value render is what `inspect` is for.
 *
 * Both halves are independently optional, and either may be missing without
 * the other:
 *   - verdict + median  ⇒ `healthy 4.4s`
 *   - verdict only      ⇒ `healthy`
 *   - median only       ⇒ `4.4s`   (status was `unknown`/absent)
 *   - neither           ⇒ `''`     (blank cell, never a placeholder)
 *
 * The duration is left UNSTYLED. It was briefly dimmed to keep the verdict
 * primary, but `chalk.gray` is bright-black (SGR 90), which is close to
 * unreadable on the dark terminal themes most people use — and an unreadable
 * number is worse than a slightly less emphatic one. The colored verdict next
 * to a plain duration already carries the hierarchy.
 *
 * Exported for tests.
 */
export function formatHealthCell(metrics: EndpointMetrics | undefined): string {
  if (!metrics) return '';
  const status = healthBadge(metrics.status);
  const p50 = metrics.runTimeMs?.p50;
  const typical = p50 === undefined ? '' : formatDuration(p50);
  if (!status) return typical;
  if (!typical) return status;
  return `${status} ${typical}`;
}

/**
 * "4.4s typical · 6.1s tail" — the percentiles with plain-language labels
 * instead of `p50`/`p95`, which say nothing to a reader who doesn't already
 * know the convention. Returns `undefined` when neither is present so the
 * caller can skip the line.
 */
function formatRunTime(runTimeMs: EndpointMetrics['runTimeMs']): string | undefined {
  if (!runTimeMs) return undefined;
  const parts: string[] = [];
  if (runTimeMs.p50 !== undefined) {
    parts.push(`${formatDuration(runTimeMs.p50)} typical`);
  }
  if (runTimeMs.p95 !== undefined) {
    parts.push(`${formatDuration(runTimeMs.p95)} tail`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/**
 * Human-readable duration from milliseconds.
 *
 * The catalog spans roughly 700ms to 450s, so a raw ms number is unreadable at
 * the top of that range (`447031ms`) and a seconds-only render is imprecise at
 * the bottom. Three bands: sub-second stays in ms, under a minute gets one
 * decimal second, above that switches to minutes.
 *
 * Exported for tests.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return chalk.gray('n/a');
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${trimZero(ms / 1000)}s`;
  return `${trimZero(ms / 60_000)}m`;
}

/** One decimal, but `4.0` renders as `4` — the trailing zero is noise. */
function trimZero(n: number): string {
  return n.toFixed(1).replace(/\.0$/, '');
}

// --- Run Detail ---

/** Where a run's body lives on the response. */
export type OutputField = 'data' | 'error' | 'output';

/**
 * The run's body and the field it came from: provider data, then its error
 * body, then stored run output. The ONE place this priority lives; the file
 * `-o` writes and what `--json` trims from stdout both follow it.
 */
export function resolveOutputSource(
  data: Pick<RunDetailResponse, 'providerResponse' | 'output'>,
): { field: OutputField; body: Record<string, unknown> } | undefined {
  const pr = data.providerResponse;
  if (pr?.data != null) return { field: 'data', body: pr.data };
  if (pr?.error != null) return { field: 'error', body: pr.error };
  if (data.output != null) return { field: 'output', body: data.output };
  return undefined;
}

/** The run's body (see `resolveOutputSource`), or undefined when there is none. */
export function resolveOutput(
  data: Pick<RunDetailResponse, 'providerResponse' | 'output'>,
): Record<string, unknown> | undefined {
  return resolveOutputSource(data)?.body;
}

/** A value the service would accept as an ISO timestamp. */
function isDate(v: unknown): v is string {
  return typeof v === 'string' && Number.isFinite(Date.parse(v));
}

/** Monid's file store: sfs.monid.ai in prod, sfs.<env>.monid.ai elsewhere. */
function isSfsLink(link: string): boolean {
  try {
    const { protocol, hostname } = new URL(link);
    return (
      protocol === 'https:' &&
      (hostname === 'sfs.monid.ai' || (hostname.startsWith('sfs.') && hostname.endsWith('.monid.ai')))
    );
  } catch {
    return false;
  }
}

const OVERFLOW_KEYS = ['download_link', 'content_type', 'link_expires_at', 'file_expires_at'];

/**
 * When a provider response is too large to return inline, the service stores
 * it and replaces the WHOLE output with one key (`data`, or `file` for
 * smolmachine downloads) holding a strict envelope:
 * `{ download_link, content_type, link_expires_at, file_expires_at? }`.
 * Returns the link for exactly that shape on our file store, else undefined.
 *
 * File results (an `image`/`audio`/`video` envelope next to provider fields,
 * or a provider-hosted URL) are not overflow: they are the result itself and
 * stay as JSON.
 *
 * Exported for tests.
 */
export function findOverflowLink(output: Record<string, unknown> | undefined): string | undefined {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return undefined;
  const values = Object.values(output);
  if (values.length !== 1) return undefined;
  return fileEnvelope(values[0])?.link;
}

/**
 * A value that is exactly the API's file envelope on our file store
 * (`{ download_link, content_type, link_expires_at, file_expires_at? }`,
 * monid-services `zArtifactOutputLive`), else undefined. The expired form
 * (`{ expired: true, … }`) has no link and is not one.
 */
function fileEnvelope(value: unknown): { link: string; contentType: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const env = value as Record<string, unknown>;
  if (!Object.keys(env).every((k) => OVERFLOW_KEYS.includes(k))) return undefined;
  if (typeof env.content_type !== 'string' || !isDate(env.link_expires_at)) return undefined;
  if (env.file_expires_at !== undefined && !isDate(env.file_expires_at)) return undefined;
  if (typeof env.download_link !== 'string' || !isSfsLink(env.download_link)) return undefined;
  return { link: env.download_link, contentType: env.content_type };
}

/**
 * The files a run produced (speech, an image, a parsed page): output fields
 * holding a file envelope, next to other fields. Not the overflow case, where
 * the envelope IS the whole body and `-o` downloads it into the file itself.
 *
 * Exported for tests.
 */
export function findOutputFiles(output: Record<string, unknown>): { key: string; link: string; contentType: string }[] {
  if (findOverflowLink(output)) return [];
  return Object.entries(output).flatMap(([key, value]) => {
    const env = fileEnvelope(value);
    return env ? [{ key, ...env }] : [];
  });
}

/**
 * When the output is only the overflow download link, the line telling the
 * user the body was not returned inline and how to save it, else undefined.
 *
 * Exported for tests.
 */
export function overflowNotice(runId: string, output: Record<string, unknown> | undefined): string | undefined {
  if (!findOverflowLink(output)) return undefined;
  const env = Object.values(output!)[0] as Record<string, unknown>;
  const expires = typeof env.link_expires_at === 'string' ? ` (link expires ${env.link_expires_at})` : '';
  const id = /^[A-Za-z0-9_-]+$/.test(runId) ? runId : `'${runId.replace(/'/g, "'\\''")}'`;
  return (
    `The response was too large to return inline: Output holds a download link to the body${expires}, ` +
    `not the result itself. Save the body with: monid runs get -r ${id} -o out.json`
  );
}

/** Common types the API's files use; anything else is saved as `.bin`. */
const EXTENSIONS: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/flac': 'flac',
  'audio/aac': 'aac',
  'audio/mp4': 'm4a',
  'audio/webm': 'webm',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'model/gltf-binary': 'glb',
  'model/gltf+json': 'gltf',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'text/html': 'html',
  'text/csv': 'csv',
  'application/json': 'json',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
};

/**
 * Where `-o out.json` saves the output field `audio` of type `audio/mpeg`:
 * `out.audio.mp3`, next to the body. Only letters, digits, `_` and `-` of
 * the field name are kept, so a name can't climb out of the directory.
 *
 * Exported for tests.
 */
export function outputFilePath(path: string, key: string, contentType: string): string {
  const base = basename(path, extname(path)) || 'output';
  const name = key.replace(/[^A-Za-z0-9_-]/g, '_') || 'file';
  const mime = contentType.split(';')[0]!.trim().toLowerCase();
  // Own keys only: `constructor` or `__proto__` must not resolve to Object's members.
  const ext = Object.hasOwn(EXTENSIONS, mime) ? EXTENSIONS[mime]! : 'bin';
  return join(dirname(path), `${base}.${name}.${ext}`);
}

/** Files above this are not downloaded: the link stays in the body. */
export const MAX_OUTPUT_FILE_BYTES = 100 * 1024 * 1024;

/** A download stopped at the size cap. */
class TooLargeError extends Error {}

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

/**
 * Download `link` to `dest` via a unique temp file and a rename, so a reader
 * never sees half a file. With `maxBytes`, refuses a larger file (by
 * `Content-Length`, or by counting when the server sends none).
 */
async function downloadTo(link: string, dest: string, maxBytes?: number): Promise<void> {
  // Plain fetch, not the API client: the link is its own credential and
  // the API key must not leave the API host.
  const res = await fetch(link, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length'));
  if (maxBytes !== undefined && Number.isFinite(declared) && declared > maxBytes) {
    await res.body.cancel().catch(() => {});
    throw new TooLargeError(`${formatSize(declared)}, over the ${formatSize(maxBytes)} limit`);
  }
  let seen = 0;
  const cap = new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length;
      if (maxBytes !== undefined && seen > maxBytes) {
        done(new TooLargeError(`over the ${formatSize(maxBytes)} limit`));
      } else done(null, chunk);
    },
  });
  const part = uniquePartPath(dest);
  try {
    await pipeline(Readable.fromWeb(res.body as NodeReadableStream), cap, createWriteStream(part));
    renameSync(part, dest);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }
}

/** What `-o` did with each file in the output, by output field. */
export interface OutputFilesResult {
  /** Field → the local file it was saved to. */
  saved: Record<string, string>;
  /** Field → why it was not saved; its link stays in the body. */
  skipped: Record<string, string>;
}

/**
 * Save each file in the output next to `path` (see `findOutputFiles`), so
 * an agent has it before its link expires. Best effort: a file that is too
 * large or fails to download is reported in `skipped` and keeps its link in
 * the body; it never fails the command. Never writes over `path` or any of
 * `keep` (the `--save` file).
 */
async function saveOutputFiles(
  output: Record<string, unknown>,
  path: string,
  keep: string[],
): Promise<OutputFilesResult | undefined> {
  const files = findOutputFiles(output);
  if (files.length === 0) return undefined;
  // Null prototype: an output field named `__proto__` must still be recorded.
  const result: OutputFilesResult = { saved: Object.create(null), skipped: Object.create(null) };
  // Compared without case: on macOS and Windows `Image.png` and `image.png`
  // are one file. Two field names can also clean to one (`a.b`, `a_b`).
  const id = (p: string) => resolve(p).toLowerCase();
  const used = new Set([path, ...keep].map(id));
  for (const { key, link, contentType } of files) {
    const first = outputFilePath(path, key, contentType);
    let dest = first;
    for (let i = 2; used.has(id(dest)); i++) dest = first.replace(/(\.[^.]+)$/, `-${i}$1`);
    used.add(id(dest));
    try {
      await downloadTo(link, dest, MAX_OUTPUT_FILE_BYTES);
      result.saved[key] = dest;
    } catch (err) {
      result.skipped[key] = err instanceof Error ? err.message : String(err);
    }
  }
  return result;
}

/** The body could not be downloaded; the file holds its download link instead. */
export class OutputDownloadError extends Error {}

/** Generous: a body can be tens of MB. A hung download must not hang the CLI. */
const DOWNLOAD_TIMEOUT_MS = 300_000;

/**
 * A temp file next to `path`, so the final rename stays on one filesystem,
 * and unique to this write: a shared `${path}.part` let `-o`'s download
 * consume a `--save` file of that name, and two writers clobber each other.
 */
function uniquePartPath(path: string): string {
  return `${path}.${process.pid}-${randomBytes(4).toString('hex')}.part`;
}

/**
 * Write the output to `path`: the body itself, downloaded when it overflowed.
 * Files inside the body are saved next to it (`saveOutputFiles`).
 */
async function saveRunOutput(
  output: Record<string, unknown>,
  path: string,
  keep: string[],
): Promise<OutputFilesResult | undefined> {
  const link = findOverflowLink(output);
  if (!link) {
    writeFileSync(path, JSON.stringify(output, null, 2));
    return saveOutputFiles(output, path, keep);
  }
  try {
    await downloadTo(link, path);
    return undefined;
  } catch (err) {
    // Keep the link so nothing is lost; `monid runs get` mints a fresh one.
    writeFileSync(path, JSON.stringify(output, null, 2));
    const reason = err instanceof Error ? err.message : String(err);
    throw new OutputDownloadError(
      `Couldn't download the response body (${reason}); ${path} holds its download link instead.`,
    );
  }
}

/**
 * Write resolved output to `path`, or explain its absence. Suppress notices in
 * JSON mode. A failed download prints a warning and exits 1 in human mode; in
 * JSON mode it throws for `writeRunOutputJson` to report.
 */
/** Print a body `-o` could not save; a provider error body was already shown. */
function printUnsavedBody(data: Pick<RunDetailResponse, 'providerResponse' | 'output'>): void {
  const source = resolveOutputSource(data);
  if (!source || source.field === 'error') return;
  console.log();
  console.log(chalk.bold('Output'));
  console.log(JSON.stringify(source.body, null, 2));
}

export async function writeRunOutput(
  data: Pick<RunDetailResponse, 'providerResponse' | 'output' | 'status'>,
  path: string,
  json?: boolean,
  /** Files the run's files must not be saved over (the `--save` file). */
  keep: string[] = [],
): Promise<OutputFilesResult | undefined> {
  const output = resolveOutput(data);
  if (!output) {
    if (!json) {
      console.log(chalk.dim(`No output to write to ${path} (status: ${data.status}).`));
    }
    return undefined;
  }
  let files: OutputFilesResult | undefined;
  try {
    files = await saveRunOutput(output, path, keep);
  } catch (err) {
    if (json) throw err;
    // The human view left this body out because `-o` was to hold it
    // (`formatRunDetail`); the write failed, so print it rather than lose it.
    printUnsavedBody(data);
    if (!(err instanceof OutputDownloadError)) throw err;
    console.log(chalk.yellow(err.message));
    process.exitCode = 1;
    return undefined;
  }
  if (!json) {
    console.log(`Output written to ${path}`);
    for (const [key, file] of Object.entries(files?.saved ?? {})) console.log(`Saved ${key} to ${file}`);
    for (const [key, reason] of Object.entries(files?.skipped ?? {})) {
      console.log(chalk.yellow(`Didn't save ${key} (${reason}); ${path} keeps its download link.`));
    }
  }
  return files;
}

/**
 * JSON-mode write: on failure, report the error on the response instead of
 * throwing, so stdout stays one JSON document that still carries the run ID.
 *
 * On success `outputFile` names where the body was saved, and a successful
 * body (it can be many megabytes) is left out of the returned document;
 * everything else on the run (ID, status, cost, HTTP status) stays. A
 * provider error body is kept: it is small, and it is what an agent reads to
 * decide what to do next. When there was no output to save, the response is
 * returned unchanged.
 */
export async function writeRunOutputJson<T extends Pick<RunDetailResponse, 'providerResponse' | 'output' | 'status'>>(
  data: T,
  path: string,
  keep: string[] = [],
): Promise<T | SavedRunJson<T> | (T & { outputError: { path: string; message: string } })> {
  let files: OutputFilesResult | undefined;
  try {
    files = await writeRunOutput(data, path, true, keep);
  } catch (err) {
    process.exitCode = 1;
    const message = err instanceof Error ? err.message : String(err);
    return { ...data, outputError: { path, message } };
  }
  const source = resolveOutputSource(data);
  if (!source) return data;

  const extra = {
    outputFile: path,
    ...(files && Object.keys(files.saved).length > 0 ? { outputFiles: files.saved } : {}),
    ...(files && Object.keys(files.skipped).length > 0 ? { outputFilesSkipped: files.skipped } : {}),
  };
  const { output, providerResponse, ...rest } = data;
  switch (source.field) {
    case 'output':
      return { ...rest, providerResponse, ...extra };
    case 'error':
      return { ...rest, output, providerResponse, ...extra };
    case 'data': {
      const { data: _saved, ...pr } = providerResponse as ProviderResponse;
      return { ...rest, output, providerResponse: pr, ...extra };
    }
  }
}

/** Shell-quote one argument for the resume hints. */
function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** The command that picks a still-running run up again (and saves it, with -o). */
export function resumeCommand(runId: string, output?: string): string {
  return `monid runs get -r ${shellQuote(runId)} -w${output ? ` -o ${shellQuote(output)}` : ''}`;
}

/**
 * What `--wait` prints when its time ran out while the run is still going:
 * the last run detail the poll saw, marked `pending`, with the command that
 * resumes it. The run is healthy, so this is not an error.
 */
export function pendingRunEnvelope<T extends { runId: string }>(
  lastResult: T,
  waitedSec: number,
  output?: string,
): T & { pending: true; waitedSec: number; resume: string } {
  return { ...lastResult, pending: true, waitedSec, resume: resumeCommand(lastResult.runId, output) };
}

/** Human-mode text for a wait that expired with the run still going. */
export function printPendingRun(
  data: RunDetailResponse,
  waitedSec: number,
  output?: string,
): void {
  formatRunDetail(data);
  console.log();
  console.log(
    `Still ${data.status} after ${waitedSec}s; the run keeps going. Do not run it again: that would start (and pay for) a second one.`,
  );
  console.log(`Save the run ID, then collect the result with: ${resumeCommand(data.runId, output)}`);
}

/**
 * The `--json` document after `-o` saved the body: `outputFile` is set, and
 * the saved success body (`output`, or the legacy `providerResponse.data`)
 * may be absent. A provider error body stays.
 */
export type SavedRunJson<T extends Pick<RunDetailResponse, 'providerResponse' | 'output'>> =
  Omit<T, 'output' | 'providerResponse'> & {
    output?: T['output'];
    providerResponse?: Omit<ProviderResponse, 'data'>;
    outputFile: string;
    /** Output field → local file, for each file in the body `-o` saved. */
    outputFiles?: Record<string, string>;
    /** Output field → why its file was not saved (its link stays in the body). */
    outputFilesSkipped?: Record<string, string>;
  };

/**
 * `--save`: write `doc` to `path` as given: the run document the API sent,
 * or the `{ error }` --json prints for a failed call. Written to a `.part`
 * file and renamed, like the overflow download, so a script never reads half
 * a file. A failed write exits 1; in JSON mode it comes back as `saveError`
 * (like `outputError`), else it prints one warning line.
 */
export function saveRun<T extends object>(
  doc: T,
  path: string,
  json?: boolean,
): T | (T & { saveError: { path: string; message: string } }) {
  const part = uniquePartPath(path);
  try {
    writeFileSync(part, JSON.stringify(doc, null, 2), { mode: 0o600 });
    renameSync(part, path);
    return doc;
  } catch (err) {
    // Best effort: a .part that can't be removed (e.g. locked on Windows) must not hide the write error.
    try { rmSync(part, { force: true }); } catch {}
    process.exitCode = 1;
    const message = err instanceof Error ? err.message : String(err);
    if (json) return { ...doc, saveError: { path, message } };
    console.log(chalk.yellow(`Couldn't write the --save file ${path} (${message}).`));
    return doc;
  }
}

/** `41` → "41s", `1680` → "28m", `3720` → "1h 2m". */
function formatWait(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.ceil(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h}h ${rest}m` : `${h}h`;
}

/**
 * The quota a run left, for the human output: "49 of 50 left, more in 28m".
 * Undefined when the server sent no remaining count.
 */
export function rateLimitText(rl: RunRateLimit | undefined): string | undefined {
  if (!rl || rl.remaining === undefined) return undefined;
  const of = rl.limit !== undefined ? ` of ${rl.limit}` : '';
  const more = rl.reset !== undefined && rl.reset > 0 ? `, more in ${formatWait(rl.reset)}` : '';
  return `${rl.remaining}${of} left${more}`;
}

export interface RunDetailOptions {
  /**
   * `-o <file>`: the body goes to this file, so the human view leaves a
   * success body out of stdout (it can be megabytes, and a text header
   * followed by JSON is neither readable nor parseable). A provider error
   * body is still shown: it is small and says what to do next. Mirrors what
   * `--json` with `-o` leaves out (`writeRunOutputJson`). If the write then
   * fails, `writeRunOutput` prints the body after all. Without `-o`, an
   * overflowed body (a download link) gets a notice on how to save it.
   */
  outputFile?: string;
}

export function formatRunDetail(data: RunDetailResponse, opts: RunDetailOptions = {}): void {
  console.log();
  console.log(chalk.bold('Run Details'));
  console.log(chalk.gray('─'.repeat(40)));
  console.log(`  Run ID:   ${data.runId}`);
  console.log(`  Provider: ${data.providerName || data.provider}`);
  console.log(`  Endpoint: ${data.endpoint}`);
  console.log(`  Status:   ${statusBadge(data.status)}`);

  // The API serializes EVERY terminal run's providerResponse, and a run that
  // never got a provider answer (TIMED_OUT, FAILED, BLOCKED) arrives as `{}`,
  // which is truthy. Key on the status number, not the object.
  const status = data.providerResponse?.httpStatus;
  if (typeof status === 'number') {
    const statusColor = status >= 400 ? chalk.red : status >= 200 && status < 300 ? chalk.green : chalk.yellow;
    console.log(`  Provider Response: ${statusColor(status.toString())}`);
  }

  if (data.cost !== undefined && data.cost !== null) {
    console.log(`  Cost:     $${data.cost.value.toFixed(4)} ${data.cost.currency}`);
  }

  console.log(`  Created:  ${formatDate(data.createdAt)}`);
  if (data.completedAt) {
    console.log(`  Completed: ${formatDate(data.completedAt)}`);
  }
  const quota = rateLimitText(data.rateLimit);
  if (quota) console.log(`  Rate limit: ${quota}`);

  const errorText = formatRunError(data.error);
  if (errorText) {
    console.log();
    console.log(chalk.red(`  Error: ${errorText}`));
  }

  if (data.controls?.length) {
    console.log();
    console.log(chalk.bold('Blocking Controls'));
    for (const control of data.controls) {
      formatRunControl(control);
    }
  }

  const normalizedInput = normalizeRunInput(data.input);
  if (normalizedInput) {
    console.log();
    console.log(chalk.bold('Input'));
    formatStructuredInput(normalizedInput);
  }

  const source = resolveOutputSource(data);
  if (source && !(opts.outputFile && source.field !== 'error')) {
    console.log();
    console.log(chalk.bold('Output'));
    console.log(JSON.stringify(source.body, null, 2));
    // `-o` downloads the body itself; without it, say that the Output above
    // is a pointer, not the result, so it isn't mistaken for an empty one.
    if (!opts.outputFile) {
      const notice = overflowNotice(data.runId, source.body);
      if (notice) {
        console.log();
        console.log(chalk.yellow(notice));
      }
    }
  }

  if (data.stoppable) {
    console.log();
    console.log(chalk.dim(`This run is stoppable. Stop it with: monid runs stop -r ${data.runId}`));
  }

  formatHints(data.hints ?? data.usage);

  console.log();
}

// --- Runs List ---

export function formatRunsList(data: RunsListResponse): void {
  if (data.items.length === 0) {
    console.log(chalk.gray('No runs found.'));
    return;
  }

  const headers = ['Run ID', 'Provider', 'Endpoint', 'Status', 'Response', 'Cost', 'Created'];
  const rows = data.items.map((r) => [
    chalk.bold(r.runId),
    r.providerName || r.provider,
    r.endpoint,
    statusBadge(r.status),
    formatHttpStatus(r.providerResponse?.httpStatus),
    r.cost ? `$${r.cost.value.toFixed(4)}` : '-',
    formatDate(r.createdAt),
  ]);

  renderTable(headers, rows);

  if (data.cursor) {
    console.log(chalk.gray(`More results available. Use --cursor ${data.cursor}`));
  }

  formatHints(data.hints ?? data.usage);
}

// --- Keys List ---

export function formatKeysList(
  keys: Record<string, CredentialKey>,
  activeLabel: string,
): void {
  const entries = Object.entries(keys);
  if (entries.length === 0) {
    console.log(chalk.gray('No API keys configured. Run "monid keys add" to add one.'));
    return;
  }

  const headers = ['Label', 'Key', 'Added At', 'Active'];
  const rows = entries.map(([label, cred]) => [
    label,
    `${cred.prefix}*******`,
    formatDate(cred.added_at),
    label === activeLabel ? chalk.green('★') : '',
  ]);

  renderTable(headers, rows);
}

// --- Balance ---

export function formatBalance(data: BalanceResponse): void {
  // Never display a negative balance — $0.00 already means "top up".
  const value = Math.max(0, data.balance.value);
  const color = value > 0 ? chalk.green : chalk.yellow;
  console.log();
  // Millionths, like the API's wallet hints and Blocking Controls: one
  // wallet reads the same number everywhere.
  console.log(`  Balance: ${color(formatUsd(value))} ${data.balance.currency}`);
  if (data.held && data.held.value > 0) {
    console.log(`  Held:    ${formatUsd(data.held.value)} ${chalk.gray('(reserved by runs and resources in progress)')}`);
  }
  // At $0, say how to fund the wallet — ONE action, like the API's top-up
  // hint: `topup.stripe` is only sent to a key that may create a checkout
  // session, so it gets the command; any other key gets the dashboard
  // (`dashboard` may be absent: fall back to the web app for this env).
  if (value <= 0 && (data.topup?.dashboard || data.topup?.stripe)) {
    const dashboard = data.topup.dashboard ?? `${WEB_BASE_URL}/wallet`;
    console.log(
      chalk.gray(
        data.topup.stripe
          ? '  To top up, run: monid topup -a <AMOUNT>'
          : `  To top up, go to ${dashboard}`,
      ),
    );
  }
  formatHints(data.hints ?? data.usage);
  console.log();
}

// --- Spend ---

function spendRow(name: string, item: UsageProvider, total: number): string[] {
  const cost = Math.max(0, item.cost);
  const share = total > 0 ? (cost / total) * 100 : 0;
  return [
    name,
    item.runs.toLocaleString('en-US'),
    formatUsd(cost),
    total <= 0 ? '-' : cost > 0 && share < 1 ? '<1%' : `${Math.round(share)}%`,
  ];
}

function moreTopHint(shown: number, total: number, top?: string): string {
  const remaining = total - shown;
  if (top === 'all') return `  ${remaining} more`;
  const next = top === '50' ? '--top all' : '--top 50 or --top all';
  return `  ${remaining} more; use ${next}`;
}

export function formatSpend(data: UsageResponse): void {
  const { runs, cost } = data.totals;
  console.log();
  console.log(
    `  ${chalk.bold(formatUsd(cost))} ${data.currency} across ${runs.toLocaleString('en-US')} run(s), ${data.from.slice(0, 10)} to ${data.to.slice(0, 10)} (${data.range})`,
  );
  if (runs === 0) {
    console.log(chalk.gray('  No runs in this range.'));
    console.log();
    return;
  }

  if (data.providers.length > 0) {
    console.log();
    renderTable(
      ['Provider', 'Runs', 'Cost', 'Share'],
      data.providers.map((p) => spendRow(p.providerName || p.provider, p, cost)),
    );
    if (data.providerCount > data.providers.length) {
      console.log(chalk.gray(moreTopHint(data.providers.length, data.providerCount, data.top)));
    }
  }

  if (data.endpoints.length > 0) {
    console.log();
    renderTable(
      ['Endpoint', 'Runs', 'Cost', 'Share'],
      data.endpoints.map((e) => spendRow(`${e.provider} ${e.endpoint}`, e, cost)),
    );
    if (data.endpointCount > data.endpoints.length) {
      console.log(chalk.gray(moreTopHint(data.endpoints.length, data.endpointCount, data.top)));
    }
  }
  console.log();
}

// --- Promo codes ---

/** The label a redeemed code shows: the signup credit by name. */
export function promoCodeLabel(kind: string, code: string): string {
  return kind === 'signup_credit' ? `Signup credit (${code})` : code;
}

/**
 * Said wherever the list shows no signup credit. The list is not proof that
 * the signup credit was never granted: a credit granted at signup can be
 * missing from it, and only redeeming `MONID-SIGNUP` tells (it answers
 * "already redeemed" when the workspace has it).
 */
export const SIGNUP_CREDIT_LIST_NOTE =
  'No signup credit is listed, but the list can miss one granted at signup. ' +
  'To check, run "monid wallet promo-codes redeem -c MONID-SIGNUP": "already redeemed" means this workspace already has it, ' +
  'and otherwise it redeems the credit now.';

/** The `-j` output with {@link SIGNUP_CREDIT_LIST_NOTE} in `notes` when no signup credit is listed. */
export function withSignupCreditNote(data: PromoCodesListResponse): PromoCodesListResponse {
  if (data.items.some((p) => p.kind === 'signup_credit')) return data;
  return { ...data, notes: [...(data.notes ?? []), SIGNUP_CREDIT_LIST_NOTE] };
}

export function formatPromoCodesList(data: PromoCodesListResponse): void {
  console.log();
  if (data.items.length === 0) {
    console.log(chalk.gray('  No promo codes listed for this workspace.'));
    console.log(chalk.gray(`  ${SIGNUP_CREDIT_LIST_NOTE}`));
    console.log();
    return;
  }
  const headers = ['Code', 'Amount', 'Redeemed'];
  const rows = data.items.map((p) => [
    chalk.bold(promoCodeLabel(p.kind, p.code)),
    chalk.green(`$${p.amount.toFixed(2)}`),
    formatDate(p.redeemedAt),
  ]);
  renderTable(headers, rows);
  if (!data.items.some((p) => p.kind === 'signup_credit')) {
    console.log(chalk.gray(`  ${SIGNUP_CREDIT_LIST_NOTE}`));
  }
  if (data.cursor) {
    console.log(chalk.gray(`More results available. Use --cursor ${data.cursor}`));
  }
  console.log();
}

export function formatRedeemPromoCode(
  code: string,
  data: RedeemPromoCodeResponse,
): void {
  console.log();
  console.log(`  Redeemed ${chalk.bold(code)}: ${chalk.green(`+$${data.amount.toFixed(2)}`)} ${data.currency}`);
  console.log(`  Balance:  ${chalk.green(formatUsd(data.balance.value))} ${data.balance.currency}`);
  console.log();
}

// --- Whoami ---

export function formatWhoami(data: WhoamiResponse): void {
  console.log();
  console.log(chalk.bold('User'));
  console.log(`  ID:       ${data.user.userId}`);
  if (data.user.username) console.log(`  Username: ${data.user.username}`);
  if (data.user.email) console.log(`  Email:    ${data.user.email}`);

  if (data.workspace) {
    console.log();
    console.log(chalk.bold('Workspace'));
    console.log(`  ID:   ${data.workspace.workspaceId}`);
    if (data.workspace.name) console.log(`  Name: ${data.workspace.name}`);
    if (data.workspace.slug) console.log(`  Slug: ${data.workspace.slug}`);
  } else {
    console.log();
    console.log(chalk.gray('  Not part of a workspace.'));
  }

  formatHints(data.hints ?? data.usage);
  console.log();
}

// --- Resources ---

export function formatResourcesList(data: ResourceListResponse): void {
  if (data.items.length === 0) {
    console.log(chalk.gray('No resources found.'));
    return;
  }

  const headers = ['Resource ID', 'Provider', 'Type', 'Identifier', 'State', 'Created'];
  const rows = data.items.map((r) => [
    chalk.bold(r.resourceId),
    r.provider,
    r.resourceType,
    r.identifier,
    resourceStateBadge(r.state),
    formatDate(r.createdAt),
  ]);

  renderTable(headers, rows);

  if (data.cursor) {
    console.log(chalk.gray(`More results available. Use --cursor ${data.cursor}`));
  }

  formatHints(data.hints ?? data.usage);
}

export function formatResourceDetail(data: ResourceWithExternal): void {
  console.log();
  console.log(chalk.bold('Resource'));
  console.log(chalk.gray('─'.repeat(40)));
  console.log(`  Resource ID: ${data.resourceId}`);
  console.log(`  Provider:    ${data.provider}`);
  console.log(`  Type:        ${data.resourceType}`);
  console.log(`  Identifier:  ${data.identifier}`);
  console.log(`  State:       ${resourceStateBadge(data.state)}`);
  if (data.phoneNumber) console.log(`  Phone:       ${data.phoneNumber}`);
  if (data.country) console.log(`  Country:     ${data.country}`);
  if (data.numberType) console.log(`  Number Type: ${data.numberType}`);
  console.log(`  Created:     ${formatDate(data.createdAt)}`);
  console.log(`  Updated:     ${formatDate(data.updatedAt)}`);
  if (data.releasedAt) {
    console.log(`  Released:    ${formatDate(data.releasedAt)}`);
    if (data.releaseReason) console.log(`  Reason:      ${data.releaseReason}`);
  }

  if (data.renewal) {
    console.log();
    console.log(chalk.bold('Renewal'));
    console.log(`  Price:        ${formatPriceCompact(data.renewal.price)}`);
    console.log(`  Cycle:        ${data.renewal.cycle}`);
    console.log(`  Period Start: ${formatDate(data.renewal.currentPeriodStart)}`);
    console.log(`  Period End:   ${formatDate(data.renewal.currentPeriodEnd)}`);
    console.log(`  Next Attempt: ${formatDate(data.renewal.renewAttemptAt)}`);
    if (data.renewal.cancelledAt) {
      console.log(`  Cancelled:    ${formatDate(data.renewal.cancelledAt)}`);
    }
    if (data.renewal.lastAttempt) {
      const la = data.renewal.lastAttempt;
      const outcome =
        la.outcome === 'SUCCEEDED' ? chalk.green(la.outcome) : chalk.red(la.outcome);
      console.log(`  Last Attempt: ${outcome} @ ${formatDate(la.at)}${la.reason ? ` (${la.reason})` : ''}`);
    }
  }

  if (data.externalDetails?.length) {
    console.log();
    console.log(chalk.bold('External Links'));
    for (const link of data.externalDetails) {
      formatExternalLink(link);
    }
  }

  formatHints(data.hints ?? data.usage);
  console.log();
}

function formatExternalLink(link: ResourceExternalJoin): void {
  const title = link.label ? `${link.displayName} (${link.label})` : link.displayName;
  console.log(`  ${chalk.gray(link.kind)} — ${title}`);
  if (link.error) {
    console.log(`    ${chalk.red(`Failed to fetch: ${link.error}`)}`);
    return;
  }
  if (link.data && Object.keys(link.data).length > 0) {
    const json = JSON.stringify(link.data, null, 2)
      .split('\n')
      .map((l) => `    ${l}`)
      .join('\n');
    console.log(json);
  }
}

export function formatResourceEvents(data: ResourceEventsResponse): void {
  if (data.items.length === 0) {
    console.log(chalk.gray('No events found.'));
    return;
  }

  const headers = ['When', 'Type', 'Cycle', 'Amount', 'Reason'];
  const rows = data.items.map((e: ResourceEvent) => [
    formatDate(e.at),
    e.type,
    e.cycle != null ? String(e.cycle) : '-',
    e.amount ? `$${e.amount.value} ${e.amount.currency}` : '-',
    e.reason ?? '-',
  ]);

  renderTable(headers, rows);

  if (data.cursor) {
    console.log(chalk.gray(`More results available. Use --cursor ${data.cursor}`));
  }

  formatHints(data.hints ?? data.usage);
}

export function formatResourceRelease(data: ResourceReleaseResponse): void {
  console.log();
  console.log(`  Resource: ${data.resourceId}`);
  console.log(`  State:    ${resourceStateBadge(data.state)}`);
  console.log(`  ${data.message}`);
  formatHints(data.hints ?? data.usage);
  console.log();
}

// --- Structured Input ---

/** Check whether a value is a non-empty object (has at least one key). */
function isNonEmpty(obj: Record<string, unknown> | null | undefined): obj is Record<string, unknown> {
  return obj != null && typeof obj === 'object' && Object.keys(obj).length > 0;
}

/**
 * Normalize a run-detail `input` field into `EndpointInput` shape.
 *
 * New API shape: `{ body, queryParams, pathParams }` nested under input.
 * Legacy shape: a flat map representing only the body — coerced to `{ body: ... }`.
 * Returns `undefined` for empty/missing input so callers can skip the section.
 */
function normalizeRunInput(raw: unknown): EndpointInput | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return undefined;

  const hasNewShape =
    'body' in obj || 'queryParams' in obj || 'pathParams' in obj;
  if (hasNewShape) {
    return obj as EndpointInput;
  }
  return { body: obj as Record<string, unknown> };
}

function formatStructuredInput(input: EndpointInput): void {
  const hasPath = isNonEmpty(input.pathParams);
  const hasQuery = isNonEmpty(input.queryParams);
  const hasBody = isNonEmpty(input.body);

  if (!hasPath && !hasQuery && !hasBody) {
    console.log('  No input required.');
    return;
  }

  if (hasPath) {
    console.log(`  ${chalk.gray('Path Params')}`);
    console.log(JSON.stringify(input.pathParams, null, 2));
  }

  if (hasQuery) {
    console.log(`  ${chalk.gray('Query Params')}`);
    console.log(JSON.stringify(input.queryParams, null, 2));
  }

  if (hasBody) {
    const label = input.bodyType ? `Body (${input.bodyType})` : 'Body';
    console.log(`  ${chalk.gray(label)}`);
    console.log(JSON.stringify(input.body, null, 2));
  }
}

// --- Hints (flexible, optional) ---

/**
 * Render an optional, free-form `hints` map that any response may carry.
 *
 * Accepts the new `hints` field or the deprecated `usage` field (callers pass
 * `data.hints ?? data.usage`). The shape is not fixed: whatever keys are present
 * are rendered as `Label: value`. Absent/empty input renders nothing.
 * `undefined`/`null` values are skipped (never printed). Object/array values
 * are JSON-stringified; everything else is coerced to a string.
 * `log` picks the stream: stdout for results, `console.error` for an
 * error's hints.
 */
export function formatHints(
  hints: Record<string, unknown> | undefined,
  log: (...args: unknown[]) => void = console.log,
): void {
  if (!hints || typeof hints !== 'object') return;
  const entries = Object.entries(hints).filter(
    ([, value]) => value !== undefined && value !== null,
  );
  if (entries.length === 0) return;

  log();
  log(chalk.bold('Hints'));
  for (const [key, value] of entries) {
    const rendered = typeof value === 'object' ? JSON.stringify(value) : String(value);
    log(`  ${chalk.gray(`${key}:`)} ${rendered}`);
  }
}

// --- Control Snapshots ---

/**
 * Format a control amount. The API sends control amounts as plain USD
 * numbers; anything else (missing, or an unexpected shape) renders as '-'
 * rather than crashing the whole run render. Millionths of a dollar (the
 * wallet's own precision) with trailing zeros dropped, but always cents:
 * 0.219685 → $0.219685, 0.5 → $0.50, 0.016 → $0.016.
 */
export function formatUsd(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '-';
  const [whole, frac = ''] = Math.max(0, n).toFixed(6).split('.');
  return `$${whole}.${frac.replace(/0+$/, '').padEnd(2, '0')}`;
}

function formatRunControl(control: RunControl): void {
  console.log(`  ${chalk.gray('Control ID:')} ${control.controlId}`);
  formatControlSnapshot(control.snapshot);
  if (control.requiredAmount !== undefined) {
    console.log(`    ${chalk.gray('Required:')}  ${formatUsd(control.requiredAmount)}`);
  }
  console.log();
}

function formatControlSnapshot(snapshot: ControlSnapshot): void {
  switch (snapshot.type) {
    case 'WORKSPACE_BUDGET':
      console.log(`    ${chalk.gray('Type:')}      Workspace Budget`);
      console.log(`    ${chalk.gray('Period:')}    ${snapshot.period}`);
      console.log(`    ${chalk.gray('Window:')}    ${formatDate(snapshot.windowStart)}`);
      console.log(`    ${chalk.gray('Limit:')}     ${formatUsd(snapshot.limitAmount)}`);
      console.log(`    ${chalk.gray('Available:')} ${formatUsd(snapshot.availableAmount)}`);
      console.log(`    ${chalk.gray('Held:')}      ${formatUsd(snapshot.heldAmount)}`);
      console.log(`    ${chalk.gray('Spent:')}     ${formatUsd(snapshot.spentAmount)}`);
      break;
    case 'WORKSPACE_RUN_CAP':
      console.log(`    ${chalk.gray('Type:')}      Workspace Run Cap`);
      console.log(`    ${chalk.gray('Limit:')}     ${formatUsd(snapshot.limitAmount)}`);
      break;
    case 'WORKSPACE_WALLET_BALANCE':
      console.log(`    ${chalk.gray('Type:')}      Wallet Balance`);
      console.log(`    ${chalk.gray('Balance:')}   ${formatUsd(snapshot.limitAmount)}`);
      console.log(`    ${chalk.gray('Held:')}      ${formatUsd(snapshot.heldAmount)}`);
      console.log(`    ${chalk.gray('Available:')} ${formatUsd(snapshot.availableAmount)}`);
      break;
    default:
      // Unknown/future control type — render raw so it still surfaces.
      console.log(`    ${JSON.stringify(snapshot, null, 2)}`);
  }
}

// --- Helpers ---

/**
 * Normalize a run-level `error` into a display string. The API may send `error`
 * as a plain string or as a structured `{ source, message }` object. Returns
 * `undefined` for empty/missing errors so callers can skip the section.
 */
function formatRunError(error: RunError | string | undefined): string | undefined {
  if (!error) return undefined;
  if (typeof error === 'string') {
    return error.trim() || undefined;
  }
  if (!error.source && !error.message) return undefined;
  const message = error.message ?? 'No details provided.';
  return error.source ? `(${error.source}) ${message}` : message;
}

function formatHttpStatus(status: number | undefined): string {
  if (status === undefined) return '-';
  const s = String(status);
  if (status >= 200 && status < 300) return chalk.green(s);
  if (status >= 300 && status < 400) return chalk.yellow(s);
  return chalk.red(s);
}

/**
 * Detect a nested price sub-expression carried inside a `PriceAmount`.
 * A `PriceAmount` may be a bare number, a `{value, currency}` money object, or
 * a nested price `{ type, amount, per? }`. This narrows to the last case.
 */
function isNestedPrice(a: PriceAmount): a is NestedPrice {
  return (
    typeof a === 'object' &&
    a !== null &&
    'type' in a &&
    'amount' in a
  );
}

/**
 * Extract a leaf dollar value from any `PriceAmount` shape, recursing through
 * nested price expressions (e.g. PER_UNIT_MATRIX → PER_TOKEN → {value}).
 * Returns `undefined` when no numeric leaf can be found (unknown/future shape).
 */
function amountValue(a: PriceAmount | undefined): number | undefined {
  if (a == null) return undefined;
  if (typeof a === 'number') return a;
  if (isNestedPrice(a)) return amountValue(a.amount);
  if (typeof a.value === 'number') return a.value;
  return undefined;
}

/** "1M", "1.5K", "1000" — compact human count for a per-unit divisor. */
function compactCount(n: number): string {
  if (n >= 1_000_000 && n % 1_000_000 === 0) return `${n / 1_000_000}M`;
  if (n >= 1_000 && n % 1_000 === 0) return `${n / 1_000}K`;
  return String(n);
}

/**
 * Render any `PriceAmount` to a compact string, recursing into nested price
 * expressions (LEAF prices on the current wire — the SAME shape for matrix
 * cells, TIERED tiers, and the top-level `default` of both):
 *  - PER_TOKEN → `$5.6 / 1M tokens` (numeric `per` divisor + `unit`)
 *  - METERED   → `$0.15 / minute` ({unit,count} `per`, or a numeric `per`
 *                divisor + `unit`: `$0.084 / second`)
 *  - PER_RESULT → `$0.001 / result`
 *  - PER_CALL / bare money → `$0.28`
 * Degrades gracefully — never `[object Object]`.
 */
function formatAmount(a: PriceAmount | undefined): string {
  if (a == null) return chalk.gray('n/a');
  if (typeof a === 'number') return `$${a}`;
  if (isNestedPrice(a)) return `${formatAmount(a.amount)}${perUnitSuffix(a)}`;
  // Plain { value, currency } money leaf.
  return typeof a.value === 'number' ? `$${a.value}` : chalk.gray('n/a');
}

/** "token" → "tokens"; leaves an already-plural noun alone. */
function pluralize(noun: string): string {
  return noun.endsWith('s') ? noun : `${noun}s`;
}

/**
 * The counted noun of a nested per-unit price: its `unit` when it names one
 * (`second`, `character`…), `token` for a PER_TOKEN leaf without one, else ''.
 */
function nestedUnitNoun(a: NestedPrice): string {
  const unit = a.unit?.toLowerCase();
  if (unit) return unit;
  return a.type === 'PER_TOKEN' ? 'token' : '';
}

/**
 * The per-unit suffix (e.g. ` / 1M tokens`, ` / second`) for a `PriceAmount`,
 * or `''` when the amount is not a nested per-unit price. A divisor of 1 is
 * implied by the noun (`/ second`, never a bare `/ 1`); a divisor with no
 * known noun is dropped rather than shown as a dangling number. Used to
 * append a shared unit after a min–max range so we render `$4-$7 / 1M tokens`
 * rather than repeating it.
 */
function perUnitSuffix(a: PriceAmount | undefined): string {
  if (a == null || typeof a === 'number' || !isNestedPrice(a)) return '';
  if (typeof a.per === 'number') {
    const noun = nestedUnitNoun(a);
    if (a.per === 1) return noun ? ` / ${noun}` : '';
    return ` / ${compactCount(a.per)}${noun ? ` ${pluralize(noun)}` : ''}`;
  }
  if (a.per != null) {
    // {unit,count} quantum (a METERED leaf).
    return ` / ${unitLabel(a.per)}`;
  }
  if (a.type === 'PER_RESULT') return ' / result';
  return '';
}

/** A matrix variant's cell — current wire `price`, old wire `amount`. */
function variantCell(v: PriceVariant): PriceAmount | undefined {
  return v.price ?? v.amount;
}

/**
 * Render a `PER_UNIT_MATRIX` as a price *range* across its variants, e.g.
 * `$4-$7 / 1M tokens`. Falls back to a single amount when there are 0–1 distinct
 * prices. The current wire has no matrix `default` (every rate is a published
 * row); older backends sent one, so it is still accepted as a last resort
 * alongside the top-level `amount`. Degrades to `formatAmount(...)` if no
 * numeric leaves can be extracted.
 */
function formatMatrixRange(p: Price): string {
  const base: PriceAmount | undefined = p.default ?? p.amount;
  const variantCells = (p.variants ?? [])
    .map(variantCell)
    .filter((a): a is PriceAmount => a != null);
  // Prefer variant cells for the range; fall back to the default/base.
  const amounts = variantCells.length > 0
    ? variantCells
    : base != null
    ? [base]
    : [];

  const values = amounts
    .map((a) => amountValue(a))
    .filter((n): n is number => n != null);

  if (values.length === 0) {
    // No numeric leaves — best effort on the default/base amount.
    return `from ${formatAmount(base)}`;
  }

  const min = Math.min(...values);
  const max = Math.max(...values);
  // Unit suffix comes from any priced cell (they share the divisor/type in
  // practice); prefer the first variant cell, else the default leaf.
  const suffix = perUnitSuffix(amounts[0]) || perUnitSuffix(p.default);

  if (min === max) {
    return `$${min}${suffix}`;
  }
  return `$${min}-$${max}${suffix}`;
}

/** "minute", "5 minutes", "month" — human unit from a {unit, count} period. */
function unitLabel(p?: { unit: string; count: number }): string {
  if (!p) return 'unit';
  const u = p.unit.toLowerCase();
  return p.count === 1 ? u : `${p.count} ${u}s`;
}

/**
 * Render a `TIERED` price compactly — DEFAULT-driven: the unit word comes
 * from the default leaf's TYPE (`$0.001/call`, `$0.001/result`, a token
 * rate…), prefixed `from` when the charge can grow (a quantity-billed
 * default, or gated add-on tiers). No default → `varies`.
 */
function formatTieredCompact(p: Price): string {
  const d = p.default;
  if (!d) return chalk.gray('varies');
  const canGrow = d.type !== 'PER_CALL' || (p.tiers?.length ?? 0) > 0;
  let base: string;
  switch (d.type) {
    case 'PER_CALL':
      base = `${formatAmount(d.amount)}/call`;
      break;
    case 'PER_RESULT':
      base = `${formatAmount(d.amount)}/result`;
      break;
    case 'METERED':
      base = `${formatAmount(d.amount)}/${
        unitLabel(typeof d.per === 'number' ? undefined : d.per)
      }`;
      break;
    default:
      // PER_TOKEN (and future leaves) render via the leaf renderer.
      base = formatAmount(d);
  }
  return canGrow ? `from ${base}` : base;
}

export function formatPriceCompact(p: Price): string {
  // Render the (possibly nested) amount once; reuse across price types.
  const amtStr = formatAmount(p.amount);
  if (p.type !== 'TIERED' && amtStr === chalk.gray('n/a')) return amtStr;
  switch (p.type) {
    case 'PER_CALL':
      return `${amtStr}/call`;
    case 'PER_RESULT': {
      const flat = amountValue(p.flatFee);
      return `${amtStr}/result${flat ? ` + $${flat} flat` : ''}`;
    }
    case 'BY_PERIOD':
      return `${amtStr}/${unitLabel(p.period)}`;
    case 'METERED':
      return `${amtStr}/${unitLabel(p.per)}`;
    case 'PER_UNIT_MATRIX':
      // Render as a price range across variants, e.g. `$4-$7 / 1M tokens`.
      // `default` carries the fallback leaf; the full table rides on
      // selectors/variants.
      return formatMatrixRange(p);
    case 'TIERED':
      return formatTieredCompact(p);
    default:
      return amtStr;
  }
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  const cut = str.slice(0, maxLen - 3);
  // Prefer a word boundary so the wrapped column never ends mid-word.
  const space = cut.lastIndexOf(' ');
  const head = space > maxLen / 2 ? cut.slice(0, space) : cut;
  return head.trimEnd() + '...';
}

/**
 * Render an ISO timestamp for display: local date AND time. Including the
 * time is what makes local-timezone rendering unambiguous — a date-only
 * render of a UTC timestamp silently shifts the calendar day for anyone
 * west of UTC (e.g. `2026-07-14T02:00Z` showed as "Jul 13, 2026").
 *
 * `new Date(garbage)` never throws — it yields an Invalid Date — so the
 * guard is `Number.isNaN(getTime())` (a try/catch here is dead code);
 * unparseable input falls back to the raw string.
 *
 * Exported for tests.
 */
export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
