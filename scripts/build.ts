import { readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const outdir = './dist';

// Read version from package.json to inject at build time
const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'));

const define = { '__PKG_VERSION__': JSON.stringify(pkg.version) };

// dist/cli.js is the CLI. dist/index.js (the `monid` bin) is a small launcher
// that checks the Node version, and the proxy opt-in, before loading it:
// the CLI bundle does not even parse on Node < 20, which would otherwise be
// a bare SyntaxError.
const builds = [
  { entry: './src/index.ts', naming: 'cli.js' },
  { entry: './src/bin.ts', naming: 'index.js' },
];

for (const { entry, naming } of builds) {
  const result = await Bun.build({
    entrypoints: [entry],
    outdir,
    naming,
    target: 'node',
    format: 'esm',
    minify: false,
    sourcemap: 'none',
    define,
  });

  if (!result.success) {
    console.error(`Build failed (${entry}):`);
    for (const log of result.logs) {
      console.error(log);
    }
    process.exit(1);
  }
}

// Ship the main skill inside the package, stamped with this package version.
// It must happen here: CI's explicit `bun run build` still sees version 0.0.0,
// and the real version only lands when `npm publish` runs prepublishOnly,
// which builds again.
const skillTemplate = readFileSync('./skill-src/monid/SKILL.md', 'utf-8');
const versionPlaceholder = '  version: "0.0.0"';
if (skillTemplate.split(versionPlaceholder).length !== 2) {
  console.error(`Build failed: skill-src/monid/SKILL.md must contain '${versionPlaceholder.trim()}' exactly once.`);
  process.exit(1);
}
const skillDir = join(outdir, 'skills', 'monid');
mkdirSync(skillDir, { recursive: true });
writeFileSync(
  join(skillDir, 'SKILL.md'),
  skillTemplate.replace(versionPlaceholder, `  version: "${pkg.version}"`),
);

// Prepend shebang to the launcher
const outFile = join(outdir, 'index.js');
const content = readFileSync(outFile, 'utf-8');
writeFileSync(outFile, `#!/usr/bin/env node\n${content}`);
chmodSync(outFile, 0o755);

console.log(`Build complete: ${outFile}`);
