# ApplyClaw for Codex

Read `CLAUDE.md` for all project instructions, routing, and behavioral rules. They apply equally to Codex.

Key points:
- Reuse the existing modes, scripts, templates, and tracker flow — do not create parallel logic.
- Store user-specific customization in `config/profile.yml`, `modes/_profile.md`, or `article-digest.md` — never in `modes/_shared.md`.
- In interactive sessions, never submit an application on the user's behalf. The optional autonomous submitter (`scripts/submitter.mjs`) only submits roles the user explicitly queued in the review UI.
- Origin: derived from [santifer/career-ops](https://github.com/santifer/career-ops) (MIT); extended with LLM triage, a review UI, drafting, an optional submitter, and outreach automation.

If the user asks you to set up or install ApplyClaw, read `docs/AGENT_SETUP.md` and follow it stage by stage.

For Codex-specific setup, see `docs/CODEX.md`.
