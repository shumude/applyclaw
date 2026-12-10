# Setup Guide

## Prerequisites

- [Claude Code](https://claude.ai/code) installed and configured
- Node.js 18+ (for PDF generation and utility scripts)
- (Optional) Go 1.21+ (for the dashboard TUI)

## Quick Start (5 steps)

### 1. Clone and install

```bash
git clone https://github.com/shumude/applyclaw.git
cd applyclaw
npm install
npx playwright install chromium   # Required for PDF generation
npx patchright install chromium   # Browser used for Handshake
cp .env.example .env              # Fill in only what you need
```

### 2. Configure your profile

```bash
cp config/profile.example.yml config/profile.yml
```

Edit `config/profile.yml` with your personal details: name, email, target roles, narrative, proof points.

### 3. Add your CV

Create `cv.md` in the project root with your full CV in markdown format. This is the source of truth for all evaluations and PDFs.

(Optional) Create `article-digest.md` with proof points from your portfolio projects/articles.

### 4. Configure portals

```bash
cp templates/portals.example.yml portals.yml
cp modes/_profile.template.md modes/_profile.md
```

Edit `portals.yml`:
- Update `title_filter.positive` with keywords matching your target roles
- Add companies you want to track in `tracked_companies`
- Customize `search_queries` for your preferred job boards

### 5. Start using

Open Claude Code in this directory:

```bash
claude
```

Then paste a job offer URL or description. ApplyClaw will automatically evaluate it, generate a report, create a tailored PDF, and track it.

### 6. Run the pipeline and the review page (optional)

```bash
npm run doctor
node scripts/scan.mjs
node scripts/triage.mjs
node ui/server.mjs        # then open http://localhost:3000
```

For a server, Tailscale access and the optional extras, follow [AGENT_SETUP.md](AGENT_SETUP.md).

## Available Commands

| Action | How |
|--------|-----|
| Evaluate an offer | Paste a URL or JD text |
| Search for offers | `/applyclaw scan` |
| Process pending URLs | `/applyclaw pipeline` |
| Generate a PDF | `/applyclaw pdf` |
| Batch evaluate | `/applyclaw batch` |
| Check tracker status | `/applyclaw tracker` |
| Fill application form | `/applyclaw apply` |

## Verify Setup

```bash
node scripts/cv-sync-check.mjs      # Check configuration
node scripts/verify-pipeline.mjs     # Check pipeline integrity
```

## Automation (Optional)

The scan, triage, review UI, drafting, and submit steps are described in the README. To try them:

```bash
cp .env.example .env              # fill in only what you use
node scripts/scan.mjs                     # scan portals
node scripts/triage.mjs           # LLM triage (uses claude -p)
node ui/server.mjs                # review UI on http://localhost:3000
```

The submitter submits roles you queue in the UI without asking again. Read the Responsible use section of the README first.

## Build Dashboard (Optional)

```bash
cd dashboard
go build -o career-dashboard .
./career-dashboard --path ..  # Opens TUI pipeline viewer
```
