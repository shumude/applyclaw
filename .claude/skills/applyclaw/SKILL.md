---
name: applyclaw
description: AI job search command center -- evaluate offers, generate CVs, scan portals, track applications
user_invocable: true
args: mode
argument-hint: "[setup | start | scan | deep | pdf | oferta | ofertas | apply | batch | tracker | pipeline | contacto | training | project | interview-prep | latex | donut | patterns | followup]"
---

# applyclaw -- Router

## Mode Routing

Determine the mode from `{{mode}}`:

| Input | Mode |
|-------|------|
| (empty / no args) | `discovery` -- Show command menu |
| JD text or URL (no sub-command) | **`auto-pipeline`** |
| `setup` | `setup` -- read `docs/AGENT_SETUP.md` and follow it |
| `start` | `start` -- see Start Mode below |
| `oferta` | `oferta` |
| `ofertas` | `ofertas` |
| `contacto` | `contacto` |
| `deep` | `deep` |
| `pdf` | `pdf` |
| `training` | `training` |
| `project` | `project` |
| `tracker` | `tracker` |
| `pipeline` | `pipeline` |
| `apply` | `apply` |
| `scan` | `scan` |
| `batch` | `batch` |
| `patterns` | `patterns` |
| `followup` | `followup` |
| `interview-prep` | `interview-prep` |
| `latex` | `latex` |
| `donut` | `donut` |

**Auto-pipeline detection:** If `{{mode}}` is not a known sub-command AND contains JD text (keywords: "responsibilities", "requirements", "qualifications", "about the role", "we're looking for", company name + role) or a URL to a JD, execute `auto-pipeline`.

If `{{mode}}` is not a sub-command AND doesn't look like a JD, show discovery.

---

## Discovery Mode (no arguments)

Show this menu:

```
applyclaw -- Command Center

Getting going:
  /applyclaw setup     → First-time setup, step by step (I do the typing)
  /applyclaw start     → Find today's jobs and open your review page

Available commands:
  /applyclaw {JD}      → AUTO-PIPELINE: evaluate + report + PDF + tracker (paste text or URL)
  /applyclaw pipeline  → Process pending URLs from inbox (data/pipeline.md)
  /applyclaw oferta    → Evaluation only A-F (no auto PDF)
  /applyclaw ofertas   → Compare and rank multiple offers
  /applyclaw contacto  → LinkedIn power move: find contacts + draft message
  /applyclaw deep      → Deep research prompt about company
  /applyclaw pdf       → PDF only, ATS-optimized CV
  /applyclaw training  → Evaluate course/cert against North Star
  /applyclaw project   → Evaluate portfolio project idea
  /applyclaw tracker   → Application status overview
  /applyclaw apply     → Live application assistant (reads form + generates answers)
  /applyclaw scan      → Scan portals and discover new offers
  /applyclaw batch     → Batch processing with parallel workers
  /applyclaw patterns  → Analyze rejection patterns and improve targeting
  /applyclaw followup  → Follow-up cadence tracker: flag overdue, generate drafts
  /applyclaw interview-prep → Prep sheet for a company + role, mapped to your story bank
  /applyclaw latex     → Export the tailored CV as LaTeX/Overleaf .tex
  /applyclaw donut     → Post-apply: research the team, propose + build a small demo, draft outreach

Inbox: add URLs to data/pipeline.md → /applyclaw pipeline
Or paste a JD directly to run the full pipeline.
```

---

## Start Mode

For someone who just wants today's jobs. Do all of it yourself and say what is happening in plain words.

1. If `cv.md`, `config/profile.yml`, `modes/_profile.md` or `portals.yml` is missing, switch to `setup`.
2. If `node_modules/` is missing, run `npm install`.
3. If there is no `data/triage/{today}.json`, run `npm run today` (scan, then score). It can take several minutes; say so first.
4. Start the review page in the background with `npm start` unless it already answers at `http://localhost:3000/api/health` (use `UI_PORT` from `.env` if set).
5. Open it in their browser (`open` on macOS, `xdg-open` on Linux, `start` on Windows) and give the address.
6. Tell them in two or three lines how many roles are worth a look and what to do next: read the shortlist, press Draft on the ones they like, and review answers before queueing anything.

Never queue or submit a role for them.

---

## Context Loading by Mode

After determining the mode, load the necessary files before executing:

### Modes that require `_shared.md` + their mode file:
Read `modes/_shared.md` + `modes/{mode}.md`

Applies to: `auto-pipeline`, `oferta`, `ofertas`, `pdf`, `latex`, `contacto`, `apply`, `pipeline`, `scan`, `batch`

### Standalone modes (only their mode file):
Read `modes/{mode}.md`

Applies to: `tracker`, `deep`, `training`, `project`, `patterns`, `followup`, `interview-prep`, `donut`

### Modes delegated to subagent:
For `scan`, `apply` (with Playwright), and `pipeline` (3+ URLs): launch as Agent with the content of `_shared.md` + `modes/{mode}.md` injected into the subagent prompt.

```
Agent(
  subagent_type="general-purpose",
  prompt="[content of modes/_shared.md]\n\n[content of modes/{mode}.md]\n\n[invocation-specific data]",
  description="applyclaw {mode}"
)
```

Execute the instructions from the loaded mode file.
