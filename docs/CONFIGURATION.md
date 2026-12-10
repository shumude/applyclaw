# Configuration and pipeline

## Requirements

- Node.js 18 or later
- [Claude Code CLI](https://claude.ai/code), installed and logged in (the pipeline shells out to `claude -p`)
- Playwright with Chromium (`npx playwright install chromium`) for PDF generation and page checks
- patchright (installed by `npm install`) for the stealth browser; it needs its own Chromium (`npx patchright install chromium`)
- Optional: Go 1.24 or later to build the terminal dashboard in `dashboard/`
- Optional: Gmail connector enabled in Claude Code, if you want the submitter to read email verification codes
- Optional: a Telegram bot, a Mailgun domain, and a Netlify token for notifications, outreach, and demo-site deploys

## Environment variables

All variables are optional and live in `.env` (see [.env.example](../.env.example)). The main ones:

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
| `GEMINI_API_KEY` | Only for the standalone `scripts/gemini-eval.mjs` evaluator |

The review page only accepts connections from the same machine unless you change `UI_HOST`. To use it from your phone or another computer, see the Tailscale steps in [docs/AGENT_SETUP.md](AGENT_SETUP.md). Never expose it to the open internet.

## Daily pipeline

On a server this is chained by `scripts/run-morning.sh` through `scripts/vm-cron-wrapper.sh` (examples of cron and systemd setup are in `scripts/ops/`). The steps are:

1. **Scan.** `scripts/scan.mjs` queries Greenhouse, Ashby, and Lever APIs for the companies in `portals.yml`. Optional extra discovery uses Bright Data (`scripts/discover-bd.mjs`) and Handshake (`scripts/scan-handshake.mjs`).
2. **Triage.** `scripts/triage.mjs` sends fresh listings, your `cv.md`, and `modes/_profile.md` to `claude -p`, which scores each listing and recommends draft, skip, or verify-first. Output goes to `data/triage/`.
3. **Review.** `ui/server.mjs` serves the shortlist. You decide which roles to pursue.
4. **Draft.** Drafting produces answers to the application questions for the roles you pick, using your CV and profile.
5. **Submit.** If you queue a role in the UI, `scripts/submit-worker.mjs` takes it from the queue and runs the submitter. If the submitter hits a question it cannot answer, it pauses the item and waits for you.

## Outreach and donuts

Two optional pieces run after you apply. Neither sends anything without you.

**Networking drafts.** `scripts/outreach-drafter.mjs` reads `data/outreach-targets.md` (format in `docs/examples/outreach-targets-example.md`), your `cv.md`, and your voice file `modes/_outreach.md` (copy `modes/_outreach.template.md` and rewrite it). It writes drafts to `data/outreach-drafts/{date}/`. You send them yourself.

**Donuts.** A donut is a small, specific piece of work made for one team you applied to, sent with a short note. `scripts/donut.mjs` runs it in phases from the review UI: research the team, propose ideas, build a small demo site, deploy it with the Netlify CLI (`NETLIFY_AUTH_TOKEN`), and draft two emails (hiring manager and recruiter) plus a LinkedIn variant under `donuts/{slug}/`. The phases are driven by the playbook in `modes/donut.md`; edit it to change how ideas are judged.

**Email.** The UI can send a drafted donut email through the Mailgun API (`MAILGUN_API_KEY`, `MAILGUN_DOMAIN`) after you press send and confirm. Use the test-send button first; it mails `OUTREACH_REPLY_TO` and is not logged. Real sends are logged to `donuts/{slug}/sent.md` so the follow-up mode can track cadence. Set `OUTREACH_FROM` to an address on a domain you have authenticated with Mailgun.
