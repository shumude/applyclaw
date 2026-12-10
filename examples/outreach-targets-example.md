# Outreach targets (example)

Copy to `data/outreach-targets.md` (gitignored). One block per person, separated
by a line containing only `---`. `scripts/outreach-drafter.mjs` drafts messages
for blocks with `status: queued`, highest `priority` first. Everyone here is fictional.

---
name: Dana Whitfield
role: Engineering Manager, Data Platform
company: Acme Analytics
type: A
channel: email
priority: high
status: queued
link: https://example.com/in/dana-whitfield
hook: Her talk on migrating batch jobs to streaming
cv_connection: Capstone pipeline project
---
name: Luis Ortega
role: Founder
company: Globex Labs
type: D
channel: linkedin
priority: medium
status: queued
hook: Launch post about their evaluation tooling
---

Fields: `name` and `company` are required. `type` is A (warm intro after applying),
B (cold, learn from you), C (cold, your work resonated) or D (founder DM).
`channel` is `linkedin`, `email` or `x`. `priority` is `high`, `medium` or `low`.
Already-contacted people are tracked in `data/outreach.tsv` and skipped.
