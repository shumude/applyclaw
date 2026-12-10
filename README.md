# ApplyClaw

ApplyClaw runs a job search from start to finish: it finds new postings, scores them against your resume, drafts and submits the applications you approve, then helps with what comes after — outreach, follow-ups and interview prep.

It runs on your own machine with your own [Claude Code](https://claude.ai/code) login. Nothing is hosted for you. Your resume and answers live in plain files on your machine; they are sent to the model that reads them and to the forms you choose, and nowhere else.

![The shortlist: each new posting scored against your resume, with a reason](docs/screenshots/triage.jpg)

*The morning shortlist. Companies and roles shown are fictional demo data.*

## What it does

**Find**
- Scans the career pages of companies you list, through the Greenhouse, Ashby and Lever APIs (`scan.mjs`). Optional extra discovery through Bright Data search and Handshake.
- Checks whether a posting is still open before you spend time on it.

**Decide**
- Triage: scores every new posting against your CV and profile and recommends draft, verify or skip (`scripts/triage.mjs`).
- Full evaluation of a single role: fit, level, pay research, posting legitimacy, and a written report (`/applyclaw` with a job link).
- Compare several offers side by side, and research a company in depth.

**Apply**
- A review page in your browser shows the shortlist, drafts and queue (`ui/server.mjs`). You can also paste in any job link.
- Drafts answers to the application questions in your voice, and remembers the answers you edit for next time.
- Generates a resume tailored to the role as a PDF or LaTeX file.
- Submits the roles you queue by driving a real browser, including signing in or creating an account and entering emailed verification codes. If it meets a question it cannot answer, it pauses and asks you.

![A drafted application: answers marked green, yellow or red by how sure the tool is](docs/screenshots/drafts.jpg)

*A draft waiting for review. Green answers are ready, yellow are worth a look, red need you.*

**After you apply**
- Donuts: researches the team behind a role, proposes a small piece of work made for them, builds and deploys it as a demo site, and drafts a note to the hiring manager and recruiter.
- Networking: drafts short outreach messages to people you list, in your own writing voice, for LinkedIn or email.
- Follow-ups: tracks who you contacted and when, flags what is overdue, and drafts the follow-up.

**Interview prep**
- Builds a prep sheet for a specific company and role: likely questions with sources, and which of your stories answers each one.
- Keeps a story bank that grows as you evaluate roles.

**Track and improve**
- One tracker for every application and its status, with a terminal dashboard to browse it.
- Analyzes your rejections for patterns and suggests how to change targeting.
- Scores a course, certificate or side-project idea against your goals before you commit to it.
- Notifies you on Telegram when drafts are ready or something needs your input.

The evaluation and apply modes also come in German, French, Japanese, Portuguese and Russian (`modes/de`, `fr`, `ja`, `pt`, `ru`).

## How you use it

There are two ways in, and they share the same files.

1. **Chat.** Open `claude` in this folder and type `/applyclaw` for the menu, or paste a job link. This covers evaluation, resume generation, company research, interview prep, follow-ups and the tracker. These modes always stop before submitting anything.
2. **Automatic.** A daily job scans and triages, and the review page lets you draft, queue for submission, and run donuts. See [Daily pipeline](#daily-pipeline).

| Command | What it does |
|---|---|
| `/applyclaw {job link or text}` | Evaluate, write a report, tailor a resume, add to the tracker |
| `/applyclaw scan` | Look for new postings |
| `/applyclaw pipeline` | Process links saved in `data/pipeline.md` |
| `/applyclaw oferta` / `ofertas` | Evaluate one role / compare several |
| `/applyclaw apply` | Help fill in a form you have open |
| `/applyclaw pdf` / `latex` | Tailored resume as PDF / LaTeX |
| `/applyclaw deep` | Company research |
| `/applyclaw contacto` | Find contacts and draft a LinkedIn message |
| `/applyclaw donut` | Post-apply research, demo and outreach |
| `/applyclaw followup` | Follow-up cadence and drafts |
| `/applyclaw interview-prep` | Prep sheet for a company and role |
| `/applyclaw tracker` / `patterns` | Status overview / rejection patterns |
| `/applyclaw training` / `project` | Judge a course or project idea |
| `/applyclaw batch` | Evaluate many roles in parallel |

## What it needs to know about you

The tool is only as good as what you tell it. All of this stays in gitignored files:

| File | What goes in it |
|---|---|
| `cv.md` | Your resume in markdown. The source for every answer and score. |
| `config/profile.yml` | Name, contact details, location, work authorization, target roles, pay range, companies to exclude. |
| `modes/_profile.md` | How you want to be framed: what you are actually good at, what you want, what you avoid. |
| `data/application-answers.md` | Your own answers to the common questions, reused across applications. |
| `portals.yml` | Which companies and job titles to watch. |
| `modes/_outreach.md` | Your writing voice for outreach (optional). |

If you open the folder in Claude Code before these exist, it walks you through creating them.

## Requirements

- Node.js 18 or later
- [Claude Code CLI](https://claude.ai/code), installed and logged in (the pipeline shells out to `claude -p`)
- Playwright with Chromium (`npx playwright install chromium`) for PDF generation and page checks
- patchright (installed by `npm install`) for the stealth browser; it needs its own Chromium (`npx patchright install chromium`)
- Optional: Go 1.24 or later to build the terminal dashboard in `dashboard/`
- Optional: Gmail connector enabled in Claude Code, if you want the submitter to read email verification codes
- Optional: a Telegram bot, a Mailgun domain, and a Netlify token for notifications, outreach, and demo-site deploys

## Setup

The easy way is to let an AI coding agent do it with you. Clone the repo, open it in your agent (Claude Code, Codex, Gemini CLI or similar), and say:

> Read docs/AGENT_SETUP.md and set this up for me.

```bash
git clone https://github.com/shumude/applyclaw.git
cd applyclaw
claude
```

The agent installs what is needed, asks you about your background and what you are looking for, writes your personal files, runs a first scan so you can check the results, and opens the review page. It then offers the optional parts: running it on a machine that stays on, reaching the review page from your phone through [Tailscale](https://tailscale.com), notifications, and outreach. It will not submit or send anything during setup.

<details>
<summary>Manual setup</summary>

```bash
npm install
npx playwright install chromium
npx patchright install chromium

cp config/profile.example.yml config/profile.yml
cp templates/portals.example.yml portals.yml
cp modes/_profile.template.md modes/_profile.md
cp .env.example .env
mkdir -p data && cp examples/application-answers-example.md data/application-answers.md
```

1. Edit `config/profile.yml` with your name, contact details, target roles and pay range.
2. Write your resume as markdown in `cv.md` (see `examples/cv-example.md` for the shape).
3. Edit `modes/_profile.md`, especially what you are strong at and what you want to avoid.
4. Edit `portals.yml` with the companies and job titles to watch.
5. Fill in only the variables you need in `.env`.
6. Run `npm run doctor`, then `node scan.mjs`, `node scripts/triage.mjs` and `node ui/server.mjs`.

[docs/AGENT_SETUP.md](docs/AGENT_SETUP.md) has the full steps, including server and Tailscale setup.

</details>

## Configuration

All variables are optional and live in `.env` (see [.env.example](.env.example)). The main ones:

| Variable | Used for |
|----------|----------|
| `CLAUDE_BIN`, `CLAUDE_MODEL` | Path to the `claude` CLI and the model used by drafters, submitters, and donut |
| `TRIAGE_MODEL` | Model for triage (falls back to `CLAUDE_MODEL`) |
| `UI_PORT` | Review UI port (default 3000) |
| `UI_HOST` | Address the review page listens on (default `127.0.0.1`, local only) |
| `UI_GIT_SYNC` | Set to `1` to commit and push data changes made in the review page; only for a private repo you own |
| `UI_PASSWORD` | HTTP basic-auth password for the UI; with none set there is no authentication |
| `UI_PUBLIC_URL` | Base URL used in notification links |
| `DATA_REPO_URL` | Your private data repo, linked from notifications |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Telegram notifications |
| `WORKDAY_VAULT_PASSPHRASE` | Encrypts the Workday account vault; losing it makes the vault unrecoverable |
| `WORKDAY_VAULT_EMAIL_BASE` | Base address for per-tenant sign-up aliases (defaults to `candidate.email`) |
| `MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `MAILGUN_REGION` | Sending outreach email |
| `OUTREACH_FROM`, `OUTREACH_REPLY_TO` | From and Reply-To addresses for outreach |
| `NETLIFY_AUTH_TOKEN` | Deploying donut demo sites |
| `GEMINI_API_KEY` | Only for the standalone `gemini-eval.mjs` evaluator |

The review page only accepts connections from the same machine unless you change `UI_HOST`. To use it from your phone or another computer, see the Tailscale steps in [docs/AGENT_SETUP.md](docs/AGENT_SETUP.md). Never expose it to the open internet.

## Daily pipeline

On a server this is chained by `scripts/run-morning.sh` through `scripts/vm-cron-wrapper.sh` (examples of cron and systemd setup are in `scripts/` and `ops/`). The steps are:

1. **Scan.** `scan.mjs` queries Greenhouse, Ashby, and Lever APIs for the companies in `portals.yml`. Optional extra discovery uses Bright Data (`scripts/discover-bd.mjs`) and Handshake (`scripts/scan-handshake.mjs`).
2. **Triage.** `scripts/triage.mjs` sends fresh listings, your `cv.md`, and `modes/_profile.md` to `claude -p`, which scores each listing and recommends draft, skip, or verify-first. Output goes to `data/triage/`.
3. **Review.** `ui/server.mjs` serves the shortlist. You decide which roles to pursue.
4. **Draft.** Drafting produces answers to the application questions for the roles you pick, using your CV and profile.
5. **Submit.** If you queue a role in the UI, `scripts/submit-worker.mjs` takes it from the queue and runs the submitter. If the submitter hits a question it cannot answer, it pauses the item and waits for you.

## Outreach and donuts

Two optional pieces run after you apply. Neither sends anything without you.

**Networking drafts.** `scripts/outreach-drafter.mjs` reads `data/outreach-targets.md` (format in `examples/outreach-targets-example.md`), your `cv.md`, and your voice file `modes/_outreach.md` (copy `modes/_outreach.template.md` and rewrite it). It writes drafts to `data/outreach-drafts/{date}/`. You send them yourself.

**Donuts.** A donut is a small, specific piece of work made for one team you applied to, sent with a short note. `scripts/donut.mjs` runs it in phases from the review UI: research the team, propose ideas, build a small demo site, deploy it with the Netlify CLI (`NETLIFY_AUTH_TOKEN`), and draft two emails (hiring manager and recruiter) plus a LinkedIn variant under `donuts/{slug}/`. The phases are driven by the playbook in `modes/donut.md`; edit it to change how ideas are judged.

**Email.** The UI can send a drafted donut email through the Mailgun API (`MAILGUN_API_KEY`, `MAILGUN_DOMAIN`) after you press send and confirm. Use the test-send button first; it mails `OUTREACH_REPLY_TO` and is not logged. Real sends are logged to `donuts/{slug}/sent.md` so the follow-up mode can track cadence. Set `OUTREACH_FROM` to an address on a domain you have authenticated with Mailgun.

## Responsible use

- The submitter can submit applications on its own once you queue a role in the UI. It does not ask again before pressing submit. Only queue roles you have read and want to apply to.
- Automating job sites, creating accounts on them, and driving them with a stealth browser may violate their terms of service. You are responsible for how you use this tool and for any consequences, including account bans.
- The tool writes answers on your behalf. Read the drafts. Language models can get facts wrong.
- The default triage rules in `scripts/triage.mjs` are tuned for a US-based new-graduate search (location handling, seniority filters, and similar). Edit them to fit your situation before relying on the results.
- The interactive Claude Code modes (`apply`, `pipeline`, and so on) stop before submitting.

See [LEGAL_DISCLAIMER.md](LEGAL_DISCLAIMER.md).

## Your data

`cv.md`, `config/profile.yml`, `portals.yml`, `modes/_profile.md`, `data/`, `reports/`, `output/`, and `donuts/` contain personal information and are gitignored. If you want them versioned or synced between machines, keep them in a separate private repo. See [DATA_CONTRACT.md](DATA_CONTRACT.md).

## More documentation

- [docs/SETUP.md](docs/SETUP.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/CUSTOMIZATION.md](docs/CUSTOMIZATION.md), [docs/SCRIPTS.md](docs/SCRIPTS.md), [docs/CODEX.md](docs/CODEX.md)
- [CLAUDE.md](CLAUDE.md) holds the instructions Claude Code reads in this repo
- [CONTRIBUTING.md](CONTRIBUTING.md)

## Based on career-ops

ApplyClaw is a derivative of [career-ops](https://github.com/santifer/career-ops) by Santiago Fernández de Valderrama, released under the MIT license. The evaluation modes, scoring system, tracker scripts, PDF generation, templates, and Go dashboard come from that project. See [LICENSE](LICENSE) for both copyright notices. This project adds the triage step, the review page, drafting, the automatic submitter, the Workday account vault, Handshake scanning, the stealth browser server, donuts, outreach email and Telegram notifications.

## License

MIT. Copyright (c) 2026 Santiago Fernández de Valderrama and shumude. See [LICENSE](LICENSE).
