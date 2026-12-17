# Monid CLI

Discover, inspect and run hundreds of paid data and AI endpoints from your terminal or your AI agent, with one key and one balance.

- Website: https://monid.ai
- Docs: https://monid.ai/docs
- Dashboard (account, wallet, API keys): https://app.monid.ai

## Install the agent skill with npx

Add the Monid skill to your coding agent (Claude Code, Codex, Cursor and others) with one command:

```bash
npx skills add monid-ai/cli
```

Add `-g` to install it for your user instead of the current project, or `-a <agent>` to choose the agent. The command installs `skills/monid/SKILL.md`, a short setup skill. The next time your agent uses it, the skill installs the CLI, runs `monid setup` and then replaces itself with the full skill that matches the installed CLI version.

To write the full skill directly, without installing the CLI globally first, run:

```bash
npx -y @monid-ai/cli@latest skill get -o <skills dir>/monid/SKILL.md
```

`<skills dir>` is the directory your agent loads skills from, for example `.claude/skills` or `.agents/skills`. The full skill still has the agent install the CLI before its first run.

## Install the CLI

```bash
npm install -g @monid-ai/cli@latest
monid setup
```

Then create an API key at https://app.monid.ai/access/api-keys and add it:

```bash
monid keys add -k <your-api-key> -l main
```

Run `monid --help` or `monid <command> --help` for every command.

## Development

```bash
bun install
bun test
bun run typecheck
bun run build   # writes dist/, including dist/skills/monid/SKILL.md
```

`skills/monid/SKILL.md` is the setup skill that `npx skills add` installs. `skill-src/monid/SKILL.md` is the full skill. The build stamps it with the package version and ships it with the CLI for `monid skill get`.
