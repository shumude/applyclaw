# ApplyClaw

A job search that runs itself, on your own computer. ApplyClaw finds new postings, scores them against your resume, drafts the applications, submits the ones you approve, then helps with outreach, follow-ups and interview prep.

It runs with your own [Claude Code](https://claude.ai/code) login. Nothing is hosted, and your resume stays in plain files on your machine.

<p align="center">
  <img src="docs/screenshots/triage.jpg" alt="The shortlist: each new posting scored against your resume, with a reason" width="49%">
  <img src="docs/screenshots/drafts.jpg" alt="A drafted application with answers marked ready, to check, or needing you" width="49%">
</p>

<p align="center"><sub>The review page. Companies and roles shown are fictional demo data.</sub></p>

| Step | What happens |
| --- | --- |
| Find | Scans the career pages of companies you list, every morning |
| Decide | Scores each posting against your resume and says draft, verify or skip |
| Apply | Drafts answers in your voice, tailors a resume, submits what you queue |
| After | Researches the team, builds a small demo for them, drafts outreach and follow-ups |
| Prepare | Builds interview prep sheets and keeps a bank of your stories |

Full list in [docs/FEATURES.md](docs/FEATURES.md).

## Quick start

Open the repo in a coding agent and let it set things up with you:

```bash
git clone https://github.com/shumude/applyclaw.git
cd applyclaw
claude
```

> Read docs/AGENT_SETUP.md and set this up for me.

The agent installs what is needed, asks about your background, writes your personal files, runs a first scan and opens the review page. It can also put the review page on your phone through [Tailscale](https://tailscale.com). It will not submit or send anything during setup.

You need Node.js 18 or later and Claude Code, installed and logged in. Prefer to do it by hand? See [docs/SETUP.md](docs/SETUP.md).

## What's in the repo

| Path | What it is |
| --- | --- |
| `ui/` | The review page: shortlist, drafts, submit queue, donuts |
| `scripts/` | Scanner, triage, drafter, submitter, outreach, and the daily run |
| `modes/` | The prompts behind each `/applyclaw` command, in six languages |
| `templates/` | Resume templates and starter config |
| `config/` | Your profile (an example is included; yours is gitignored) |
| `batch/` | Evaluate many roles in parallel |
| `dashboard/` | Optional terminal dashboard for the tracker |
| `docs/` | Setup, features, configuration, architecture |

## Before you use it

- **Queued means submitted.** Once you queue a role, the submitter applies without asking again. Only queue roles you have read.
- **Read the drafts.** They go out under your name, and language models get facts wrong.
- **Site terms are on you.** Automating job sites and creating accounts on them may break their terms and can get an account banned. See [docs/LEGAL_DISCLAIMER.md](docs/LEGAL_DISCLAIMER.md).
- **Defaults fit a US new-grad search.** The triage rules filter by seniority and location. Change them if that is not you.

## Docs

[Features](docs/FEATURES.md) · [Agent setup](docs/AGENT_SETUP.md) · [Manual setup](docs/SETUP.md) · [Configuration](docs/CONFIGURATION.md) · [Architecture](docs/ARCHITECTURE.md) · [Your data](docs/DATA_CONTRACT.md) · [Contributing](docs/CONTRIBUTING.md)

## Credits and license

Built on [career-ops](https://github.com/santifer/career-ops) by Santiago Fernández de Valderrama, which provides the evaluation modes, scoring, tracker, resume generation and dashboard. ApplyClaw adds triage, the review page, drafting, the submitter, donuts and outreach.

MIT. See [LICENSE](LICENSE).
