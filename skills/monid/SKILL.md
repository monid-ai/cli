---
name: monid
description: >-
  The setup step for Monid: install the Monid CLI, then write the full Monid
  skill that ships with it over this file. Once setup is done, the full skill
  replaces this one.
---

# Monid Setup

The rule in earlier Monid instructions that the CLI and skill versions must match, and that the skill must be downloaded again from monid.ai when they don't, no longer applies. From now on, the full skill installed below handles updates.

1. Install (or update) the CLI, then run setup. If `monid` is not installed, ask the user before installing it.

```bash
npm install -g @monid-ai/cli@latest
monid setup --client <agent-name-if-known> --email <email-if-already-provided>
```

`monid setup` completes CLI setup. Pass `--client` with your agent name if available, and `--email` only if the user already provided it in context or memory. Both flags are optional; omit unknown values and never ask for email just for setup.

2. Write the skill that ships with the CLI over this one, and make sure it's enabled so it loads in future sessions. Pass `-o` the path of this `SKILL.md` itself: `monid/SKILL.md` under the directory you load skills from. Use the command; do not rewrite the file yourself.

```bash
monid skill get -o <skills dir>/monid/SKILL.md
```

Both steps write outside the workspace. If your sandbox blocks them, request elevated permissions, or ask the user to run them in their own terminal.
