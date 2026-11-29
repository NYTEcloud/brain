# Rules for AI agents

## This repository

B.R.A.I.N. V1 client packages for Node.js and Python, plus LangChain and LlamaIndex retrievers. This is the client-library repo, not the hosted BRAIN service (`brain-hosted`).

Default branch: `main`.

Read these first and follow them. This file does not replace them:

- `CONTRIBUTING.md`
- `README.md`

## NYTE ops protocol (all agents)

- Cloudflare: pin account `e6034c2de72c626a8320bac8cd78f65d` (set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`). Never use a default wrangler login. Never use the MidSouth Cloudflare account.
- PRs only. No direct pushes or force pushes to `main` or prod branches. Open a pull request against this repo's default branch.
- CI runs on box runners (`box`, `box-deploy`) when the repo has workflows; Actions budget stays at $0. Never run untrusted AI-generated code on the box (it holds `~/.secrets` and 1Password); such jobs use GitHub-hosted runners.
- `cancel-in-progress: true` only on test/CI workflows, never on deploy or promote.
- Never put secret values in Git, PRs or B.R.A.I.N.; list secret NAMES only. Secrets belong in 1Password or `~/.secrets`.
- Log to B.R.A.I.N. with a tag: `[DEPLOY]`, `[MIGRATION]`, `[SECRET]`, `[NOTE]`. Use your own bot profile. Never put secrets in notes.
- Independent review: `nyte-verify NYTEcloud/<repo> <pr>` (ends with `Verified by: <model id>`).
- No test calls or texts to real numbers without owner approval. App copy: no em or en dashes; buttons have text labels.
- B.R.A.I.N. endpoint: `https://brain.nyte.cloud` is the only BRAIN URL to configure (`~/.config*/brain/config.json`, MCP, scripts). Staging: `https://staging-brain.nyte.cloud`. `brain.telonyte.com` is a legacy alias; do not add new references to it.
- Anything that spends money, contacts people, or changes live or prod systems needs the owner's yes.
- Full protocol: https://github.com/NYTEcloud/nyte-ops/blob/main/PROTOCOL.md

## Quick handoff (4 lines)

Current summary:

1. State: see open PRs at https://github.com/NYTEcloud/brain/pulls and the latest B.R.A.I.N. notes (`brain find "brain"`).
2. Deploys: Package publishing only when the owner approves. No Worker or site deploy from this repo.
3. Next step: read AGENTS.md, then the newest PR and B.R.A.I.N. notes for this repo before changing anything.
4. Owner: B.R.A.I.N. client libraries; ops contact: Operations bot.

## Design rules (Kyle, Nov 27 2026)

- Current build phase, full layout freedom: bots may freely build new pages, wireframes and functional layouts.
- Use existing `@nyte/ui` components and semantic CSS variables only. No raw hex overrides and no one-off CSS files.
- Romina (@romina-ch) owns the design language in `NYTEcloud/nyte-shared` (design tokens, theme and CSS variables, base `@nyte/ui` primitives). When she publishes updated tokens and components, `@nyte/ui` is synced outward to every app, so her visual layer updates without touching bot-built features or logic. Build on the tokens and components, not around them, so the sync lands cleanly.
- Do not add CODEOWNERS entries in app repos that would block app PRs.
- Never touch branches, local folders or open PRs authored by the design lead (`romina-ch`).

## Execution loop (Kyle, Nov 27 2026): every bot

1. Plan and orchestrate: Grok Bot plans the work and runs git and wrangler itself.
2. Generate and edit: heavy code generation and multi-file edits go to `~/.local/bin/nyte-fast-code` (Cerebras).
3. Triage and lint: `~/.local/bin/nyte-triage` (KOGEAI first, Groq fallback) for log parsing, summaries, banned-word checks and em or en dash checks.
4. Verify before merge: `~/.local/bin/nyte-verify NYTEcloud/<repo> <pr>` (Anthropic, newest model from `/v1/models`, today `claude-fable-5-2`) reviews the final git diff. Max 2 fix cycles, then a human reviews. It posts `Verified by: <model id>` on the PR and in the PR description; add the same line to `HANDOFF.md` when you update it. Use the exact model ID it reports.

## KOGEAI

Bulk low-stakes LLM work (summaries, status and notes, first drafts, log and CI triage, and simple contained edits) goes through KOGEAI via `nyte-triage` or the gateway (model `kogeai`, header `X-KOGEAI-Caller`). Groq fallback is automatic. The gateway is only reachable from the Operations box, not from deployed Workers.

For KOGEAI code edits, ask for the whole file in a fenced block labeled with the path. Do not ask for unified diffs. The caller writes the file, makes the diff, and runs tests. Contract-heavy code stays on `nyte-fast-code` or Claude. `nyte-verify` final review never uses KOGEAI.

Shared Grok Bot skills: "NYTE working rules" and "KOGEAI triggers".
