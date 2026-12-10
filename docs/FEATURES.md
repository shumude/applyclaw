# Features

**Find**
- Scans the career pages of companies you list, through the Greenhouse, Ashby and Lever APIs (`scripts/scan.mjs`). Optional extra discovery through Bright Data search and Handshake.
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

## Two ways to use it

There are two ways in, and they share the same files.

1. **Chat.** Open `claude` in this folder and type `/applyclaw` for the menu, or paste a job link. This covers evaluation, resume generation, company research, interview prep, follow-ups and the tracker. These modes always stop before submitting anything.
2. **Automatic.** A daily job scans and triages, and the review page lets you draft, queue for submission, and run donuts. See [CONFIGURATION.md](CONFIGURATION.md#daily-pipeline).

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
