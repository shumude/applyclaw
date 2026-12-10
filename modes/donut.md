# Mode: donut — post-apply outreach with something made for the team

A donut is a small, specific piece of work built for one team you already applied to,
sent with a short note to the hiring manager and recruiter. It runs after the
application is submitted. Keep it to a few per week; it only works when each one is
clearly made for that team.

Everything for one donut lives in `donuts/<slug>/`. Research, ideas and the
recommendation go in ONE file, `notes.md`. Format inside each section is free.
Do not create extra planning files.

## 1. Research and propose

Find the specific team behind the role, not just the company. Use the JD, the
company's engineering/product posts, launch notes, talks, docs and public repos.
Write to `notes.md`:

- `## Team` — who they are and what the role sits inside.
- `## Contacts` — the likely hiring manager and a recruiter, each with the public
  source you found them in. If you cannot find one, say so; never guess an email.
- `## What they ship / complain about / brag about` — concrete, sourced items.
- `## Ideas` — 1 to 3 candidates, each with: pitch, why this team, format,
  four-test results, build budget.
- `## Recommendation` — which idea and why.

### The four tests (every idea must pass all four)

1. **Not-generic test.** Could any applicant with the same background have built
   this without reading about the team? If yes, it fails. It must show legwork
   specific to their domain or product.
2. **Screenshot test.** Does one screenshot make someone want to open it or forward it?
3. **Cool-about-their-work test.** Is it aimed at something the team visibly cares
   about, struggles with or is proud of, backed by a research item?
4. **Build budget.** Can it be built and deployed in about a day?

Then stop. The user picks an idea, or asks for another round.

## 2. Build

Build only the idea the user picked, in `donuts/<slug>/build/`. A static site is the
default. Use the frontend-design skill if it is installed; the result must not look
like a template. Use public or synthetic data only; never the company's private data,
logos used as endorsement, or anything implying affiliation. Include a short footer
saying who made it and why. Deploy, then record under `## Artifact` in `notes.md`:
deployed URL, what was built, known limitations.

## 3. Draft outreach

Draft one email for the hiring manager and one for the recruiter, plus a short
LinkedIn variant of each. Use `modes/_outreach.md` for voice. Each message must
reference a specific item from the research and link the artifact. If you cannot tie
a message to a specific research item, halt and say why instead of writing a generic one.

## 4. Send

The user sends. Never send on your own. Sent messages are logged so the `followup`
mode can track cadence.
