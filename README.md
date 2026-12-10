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

You need [Claude Code](https://claude.ai/code), installed and signed in. You do not need to know how to code. Open Claude Code and paste this:

> Download https://github.com/shumude/applyclaw into my Documents folder and set it up for me. Follow docs/AGENT_SETUP.md.

Claude installs what is needed, asks about your background and what you want, runs a first search and opens your shortlist in the browser. It will not submit or send anything during setup.

After that, open Claude Code in the `applyclaw` folder whenever you want and say:

> Show me today's jobs.

It works on a Mac or Linux computer, or on a small server that stays on so the search runs every morning and you can check it from your phone through [Tailscale](https://tailscale.com). Claude can set up either. On Windows, use WSL.

Already comfortable in a terminal? `git clone`, then `/applyclaw setup` in Claude Code, or follow [docs/SETUP.md](docs/SETUP.md) by hand. `npm run today` runs the search and `npm start` opens the review page.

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
