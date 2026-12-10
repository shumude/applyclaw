# Setup guide for AI coding agents

You are an AI coding agent (Claude Code, Codex, Gemini CLI or similar) and a person
has asked you to set up ApplyClaw for them. Work through the stages below with them.
The person may not be technical: explain what each step is for in one plain sentence,
run the commands yourself, and ask them only for things you cannot know or do.

## Ground rules

- **Ask before you install anything system-wide** (Node, Go, Chrome, Tailscale) or use `sudo`.
- **Personal files stay local.** `cv.md`, `config/profile.yml`, `modes/_profile.md`,
  `portals.yml`, `data/`, `.env` and the other paths in `.gitignore` must never be
  committed, pushed, pasted into an issue, or sent anywhere except the model you run on.
- **Secrets go in `.env` only.** Ask the person to paste tokens into `.env` themselves
  when possible. Never echo a secret back in chat or put one in a command you print.
- **Never submit an application, send an email or message, or queue a role during setup.**
  Setup ends with the person looking at their own shortlist.
- **Do one stage at a time** and confirm it works before moving on. Stages 1–4 are the
  core. Everything in stage 5 and later is optional: ask which they want, skip the rest.
- If a command fails, read the error and fix the cause. Do not work around a failure by
  disabling a check.

## Stage 0 — Find out what they want

Ask, in one message:

1. Will this run on this computer only, or on a server/spare machine that stays on?
2. Do they want it only to find and score jobs, or also to draft and submit applications?
3. Do they want to open the review page from their phone or another computer?
4. Which extras: Telegram notifications, outreach and donuts, Handshake (students)?

Use the answers to decide which stages to run. A sensible first setup is stages 1–4 on
their own computer, with nothing optional.

## Stage 1 — Install

```bash
node --version          # need 18 or later
npm install
npx playwright install chromium
npx patchright install chromium
claude --version        # the pipeline shells out to `claude -p`; must be logged in
```

If `claude` is missing or not logged in, stop and help them install and sign in to
Claude Code first. Go is only needed for the optional terminal dashboard in `dashboard/`.

## Stage 2 — Their information

Create each file by interviewing the person. Do not invent facts about them; if
something is unknown, leave a clearly marked blank and tell them.

| File | How to create it |
|---|---|
| `cv.md` | Ask for their resume (pasted text, a file, or a LinkedIn export). Convert to clean markdown. Shape: `docs/examples/cv-example.md`. |
| `config/profile.yml` | Copy `config/profile.example.yml`. Fill in name, email, phone, location, links, work authorization (`location.visa_status`), target roles, pay range, and `preferences.excluded_companies` (companies they never want to see). |
| `modes/_profile.md` | Copy `modes/_profile.template.md`. The sections **Stack reality** and **What I'm looking for / Avoiding** matter most: triage reads them. Ask what they are strong at, what they can do with help, and what they do not want. Be honest, not flattering. |
| `portals.yml` | Copy `templates/portals.example.yml`. Set the title filters to their target roles and trim or extend the company list with them. |
| `data/application-answers.md` | Copy `docs/examples/application-answers-example.md`. Draft each answer from the interview and have them correct it; these get reused in real applications. |
| `.env` | `cp .env.example .env`. Leave everything commented until a later stage needs it. |

The triage rules in `scripts/triage.mjs` (experience cutoffs, location handling) assume
a US-based, early-career search. If that is not this person, tell them, and adjust the
hard-disqualifier section of the prompt and the regex filters near the top of the file
with their agreement.

Then run `npm run doctor` and fix anything it reports.

## Stage 3 — First run

```bash
node scripts/scan.mjs                 # finds postings; no model cost
node scripts/triage.mjs       # scores them; uses their Claude Code plan
```

Show them the top of today's file in `data/triage/` and ask whether the scores look
right. If good roles were skipped or bad ones ranked high, fix `modes/_profile.md` or
`portals.yml` and run triage again. Do not move on until the shortlist looks sensible to them.

## Stage 4 — The review page

```bash
node ui/server.mjs            # then open http://localhost:3000
```

Walk them through it: the shortlist, drafting answers for a role, editing a draft.
Explain that **queueing a role for submission makes the tool submit it without asking
again**, so they should only queue roles they have read. If they only want find-and-score,
tell them they never need the queue.

For a setup on their own computer, this is a complete install. Stop here unless they
asked for more.

## Stage 5 — Running on a server (optional)

For a machine that stays on. Steps assume Linux with systemd.

1. **Background services.** Copy `scripts/ops/applyclaw-ui.service` and
   `scripts/ops/applyclaw-submit-worker.service` to `~/.config/systemd/user/`, replace
   `YOUR_USER` and the paths, then `systemctl --user enable --now applyclaw-ui`.
   Enable the submit worker only if they want automatic submission.
2. **Daily run.** Add a cron entry that runs `scripts/run-morning.sh` at a time they
   choose. Set `TZ` in `.env` to their timezone. Use `scripts/vm-cron-wrapper.sh` only if
   they keep their data in a private git repo of their own: it pulls, commits and pushes.
3. **A browser the submitter can use.** The submitter drives a real Chrome window, so a
   server needs a display (a desktop session, or Xvfb with VNC). Run
   `scripts/browser-setup.sh` once so they can sign in to the job sites they use; the
   sign-ins are kept in `~/.cache/applyclaw-pw-profile`.

## Stage 6 — Reaching the review page from other devices with Tailscale (optional)

Tailscale puts their devices on a private network so the page is reachable from their
phone or laptop without being on the public internet.

1. Have them create a Tailscale account and install the app on the devices they will
   browse from. Install it on the machine running ApplyClaw (`https://tailscale.com/download`)
   and run `sudo tailscale up`; they finish sign-in in the browser.
2. Leave `UI_HOST` unset so the page stays local, and publish it to their private network:
   ```bash
   tailscale serve --bg 3000
   tailscale serve status       # shows the https://<machine>.<tailnet>.ts.net address
   ```
   Flags differ between versions; check `tailscale serve --help` if that fails.
   Use `serve`, never `funnel`: funnel publishes to the whole internet.
3. Put that address in `.env` as `UI_PUBLIC_URL` so notification links work, set a
   `UI_PASSWORD`, and restart the UI.
4. Have them open the address on their phone to confirm.

If they cannot use Tailscale, the fallback is `UI_HOST=0.0.0.0` with a strong
`UI_PASSWORD` on a network they trust. Never forward port 3000 on a router or open it in
a cloud firewall.

## Stage 7 — Extras (optional, one at a time)

- **Telegram notifications.** They create a bot with @BotFather and send it a message.
  Put `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`. Test: `node scripts/notify.mjs "hello"`.
- **Email verification codes.** Some sites email a code during an application. Enabling
  the Gmail connector in their Claude Code account lets the submitter read it. This gives
  the model access to their inbox; explain that before they turn it on.
- **Workday accounts.** Set `WORKDAY_VAULT_PASSPHRASE` in `.env` to a long random value
  and tell them to save it in a password manager. It encrypts the per-company accounts
  the tool creates; if it is lost, those passwords are unrecoverable.
- **Outreach and donuts.** Copy `modes/_outreach.template.md` to `modes/_outreach.md` and
  rewrite it in their voice. For donut demo sites, set `NETLIFY_AUTH_TOKEN`. To send
  email from the review page, set `MAILGUN_API_KEY`, `MAILGUN_DOMAIN` and `OUTREACH_FROM`
  on a domain they have verified with Mailgun; otherwise they copy drafts and send by hand.
- **Handshake** (students). Set `HANDSHAKE_SCHOOL_SLUG` to their school's Handshake
  subdomain and run `node scripts/hs-login.mjs` so they can sign in once.

## Finish

Tell them, in a short list: what is installed, what runs automatically and when, where
their personal files are, how to open the review page, and how to pause everything
(the pause button in the review page stops the daily run; `systemctl --user stop applyclaw-submit-worker` stops submissions).
Remind them that automating job sites can break those sites' terms and that they are
responsible for what gets submitted in their name.
