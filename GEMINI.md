# ApplyClaw — AI Job Search Pipeline (Gemini CLI)

> This file is auto-loaded by the Gemini CLI as persistent context.
> It is the Gemini equivalent of CLAUDE.md.
> All slash commands are defined in `.gemini/commands/`.

## What is applyclaw

AI-powered job search automation: pipeline tracking, offer evaluation, CV generation, portal scanning, batch processing. Originally built on Claude Code, now fully supported on Gemini CLI and OpenCode.

## Origin

ApplyClaw is derived from [santifer/career-ops](https://github.com/santifer/career-ops) (MIT). This fork extends it with LLM triage, a review UI, drafting, an optional autonomous submitter, and outreach automation. The automation scripts under `scripts/` and `ui/` are driven by `claude -p`; see `CLAUDE.md`.

## Data Contract (CRITICAL)

**User Layer (personal data — your personalizations live here):**
- `cv.md`, `config/profile.yml`, `modes/_profile.md`, `article-digest.md`, `portals.yml`
- `data/*`, `reports/*`, `output/*`, `interview-prep/*`

**System Layer (shared code and prompts — do NOT put user data here):**
- `modes/_shared.md`, `modes/oferta.md`, all other modes
- `GEMINI.md`, `CLAUDE.md`, `scripts/*`, `templates/*`, `batch/*`

**THE RULE:** When the user asks to customize anything (archetypes, narrative, negotiation scripts, proof points, location policy, comp targets), ALWAYS write to `modes/_profile.md` or `config/profile.yml`. NEVER edit `modes/_shared.md` for user-specific content.

## Gemini CLI Commands

When using [Gemini CLI](https://github.com/google-gemini/gemini-cli), the following slash commands are available (defined in `.gemini/commands/`):

| Command | Claude Code Equivalent | Description |
|---------|------------------------|-------------|
| `/applyclaw` | `/applyclaw` | Show menu or evaluate JD |
| `/applyclaw-pipeline` | `/applyclaw pipeline` | Process pending URLs from inbox |
| `/applyclaw-evaluate` | `/applyclaw oferta` | Evaluate job offer (A-G scoring) |
| `/applyclaw-compare` | `/applyclaw ofertas` | Compare and rank multiple offers |
| `/applyclaw-contact` | `/applyclaw contacto` | LinkedIn outreach |
| `/applyclaw-deep` | `/applyclaw deep` | Deep company research |
| `/applyclaw-pdf` | `/applyclaw pdf` | Generate ATS-optimized CV |
| `/applyclaw-training` | `/applyclaw training` | Evaluate course/cert |
| `/applyclaw-project` | `/applyclaw project` | Evaluate portfolio project |
| `/applyclaw-tracker` | `/applyclaw tracker` | Application status overview |
| `/applyclaw-apply` | `/applyclaw apply` | Live application assistant |
| `/applyclaw-scan` | `/applyclaw scan` | Scan portals for new offers |
| `/applyclaw-batch` | `/applyclaw batch` | Batch processing |
| `/applyclaw-patterns` | `/applyclaw patterns` | Analyze rejection patterns |
| `/applyclaw-followup` | `/applyclaw followup` | Follow-up cadence tracker |

**All commands share the same evaluation logic** in `modes/*.md`. The `modes/` files are shared between Claude Code, OpenCode, and Gemini CLI.

## First Run — Onboarding

**Full setup:** if the user asks you to set up or install ApplyClaw, or any of the files below is missing, read `docs/AGENT_SETUP.md` and follow it stage by stage. It covers install, the user's personal files, the first run, the review page, running on a server, Tailscale access and the optional extras.

**Before doing anything else, check if the system is set up.** Run silently every session:

1. Does `cv.md` exist?
2. Does `config/profile.yml` exist (not just profile.example.yml)?
3. Does `modes/_profile.md` exist (not just _profile.template.md)?
4. Does `portals.yml` exist (not just templates/portals.example.yml)?

If `modes/_profile.md` is missing, copy from `modes/_profile.template.md` silently.

**If ANY of these is missing, enter onboarding mode.** Guide the user step by step — ask for their CV, fill the profile, set up the tracker. See `CLAUDE.md` for the full onboarding script (identical logic applies here).

## Skill Modes

| If the user... | Mode to load |
|----------------|-------------|
| Pastes JD or URL | auto-pipeline → read `modes/_shared.md` + `modes/auto-pipeline.md` |
| Asks to evaluate offer | read `modes/_shared.md` + `modes/oferta.md` |
| Asks to compare offers | read `modes/_shared.md` + `modes/ofertas.md` |
| Wants LinkedIn outreach | read `modes/_shared.md` + `modes/contacto.md` |
| Asks for company research | read `modes/deep.md` |
| Preps for interview | read `modes/interview-prep.md` |
| Wants to generate CV/PDF | read `modes/_shared.md` + `modes/pdf.md` |
| Evaluates a course/cert | read `modes/training.md` |
| Evaluates portfolio project | read `modes/project.md` |
| Asks about application status | read `modes/tracker.md` |
| Fills out application form | read `modes/_shared.md` + `modes/apply.md` |
| Searches for new offers | read `modes/_shared.md` + `modes/scan.md` |
| Processes pending URLs | read `modes/_shared.md` + `modes/pipeline.md` |
| Batch processes offers | read `modes/_shared.md` + `modes/batch.md` |
| Asks about rejection patterns | read `modes/patterns.md` |
| Asks about follow-ups | read `modes/followup.md` |

## Main Files

| File | Function |
|------|----------|
| `data/applications.md` | Application tracker |
| `data/pipeline.md` | Inbox of pending URLs |
| `portals.yml` | Query and company config |
| `templates/cv-template.html` | HTML template for CVs |
| `scripts/generate-pdf.mjs` | Playwright: HTML to PDF |
| `article-digest.md` | Proof points from portfolio (optional) |
| `interview-prep/story-bank.md` | Accumulated STAR+R stories |
| `scripts/gemini-eval.mjs` | Standalone Gemini API evaluator (no CLI required) |

## Ethical Use — CRITICAL

- **In interactive sessions, NEVER submit an application without the user reviewing it first.** Fill forms, draft answers, generate PDFs — but always STOP before clicking Submit. The user makes the final call.
- **The optional autonomous submitter** (`scripts/submitter.mjs`, run by `scripts/submit-worker.mjs`) only submits roles the user explicitly queued in the review UI. Never enqueue a role or start the worker on the user's behalf unless asked.
- **Strongly discourage low-fit applications.** If a score is below 4.0/5, explicitly recommend against applying.
- **Quality over speed.** A well-targeted application to 5 companies beats a generic blast to 50.

## Pipeline Integrity

1. **NEVER edit applications.md to ADD new entries** — Write TSV in `batch/tracker-additions/` and `node scripts/merge-tracker.mjs` handles the merge.
2. Run `node scripts/verify-pipeline.mjs` to check health.
3. All reports MUST include `**URL:**` and `**Legitimacy:**` in the header.
4. All statuses MUST be canonical (see `templates/states.yml`).
