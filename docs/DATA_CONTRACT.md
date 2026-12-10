# Data Contract

This document defines which files belong to the **system** (shared code and prompts, tracked in the public repo) and which belong to the **user** (personal data, gitignored).

## User Layer (personal, gitignored)

These files contain your personal data, customizations, and work product. Do not commit them to the public repo. If you want them versioned, keep them in a separate private repo.

| File | Purpose |
|------|---------|
| `cv.md` | Your CV in markdown |
| `config/profile.yml` | Your identity, targets, comp range |
| `modes/_profile.md` | Your archetypes, narrative, negotiation scripts |
| `article-digest.md` | Your proof points from portfolio |
| `interview-prep/story-bank.md` | Your accumulated STAR+R stories |
| `portals.yml` | Your customized company list |
| `data/applications.md` | Your application tracker |
| `data/pipeline.md` | Your URL inbox |
| `data/scan-history.tsv` | Your scan history |
| `data/follow-ups.md` | Your follow-up history |
| `reports/*` | Your evaluation reports |
| `output/*` | Your generated PDFs |
| `jds/*` | Your saved job descriptions |
| `donuts/*` | Outreach research, demo sites, and email drafts |
| `.env` | Your secrets and settings |
| `data/workday-accounts.json.enc` | Encrypted Workday account vault |

## System Layer (shared)

These files contain system logic, scripts, templates, and instructions. They contain no personal data.

| File | Purpose |
|------|---------|
| `modes/_shared.md` | Scoring system, global rules, tools |
| `modes/oferta.md` | Evaluation mode instructions |
| `modes/pdf.md` | PDF generation instructions |
| `modes/scan.md` | Portal scanner instructions |
| `modes/batch.md` | Batch processing instructions |
| `modes/apply.md` | Application assistant instructions |
| `modes/auto-pipeline.md` | Auto-pipeline instructions |
| `modes/contacto.md` | LinkedIn outreach instructions |
| `modes/deep.md` | Research prompt instructions |
| `modes/ofertas.md` | Comparison instructions |
| `modes/pipeline.md` | Pipeline processing instructions |
| `modes/project.md` | Project evaluation instructions |
| `modes/tracker.md` | Tracker instructions |
| `modes/training.md` | Training evaluation instructions |
| `modes/patterns.md` | Pattern analysis instructions |
| `modes/followup.md` | Follow-up cadence instructions |
| `modes/de/*` | German language modes |
| `CLAUDE.md` | Agent instructions |
| `AGENTS.md` | Codex instructions |
| `scripts/*` | Utility scripts, triage, drafting, submitter, scanners, notifications, cron wrappers |
| `ui/*` | Review UI |
| `scripts/ops/*` | systemd unit templates |
| `batch/batch-prompt.md` | Batch worker prompt |
| `batch/batch-runner.sh` | Batch orchestrator |
| `dashboard/*` | Go TUI dashboard |
| `templates/*` | Base templates |
| `templates/fonts/*` | Self-hosted fonts |
| `.claude/skills/*` | Skill definitions |
| `docs/*` | Documentation |
| `package.json` | Package manifest and current version number |
| `docs/DATA_CONTRACT.md` | This file |

## The Rule

**If a file is in the User Layer, it must stay out of the public repo, and no script may hardcode its contents.**

**If a file is in the System Layer, it must not contain personal data. Put customizations in the User Layer instead.**
