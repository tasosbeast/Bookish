# Bookish workflow

## One place for work

- [GitHub Issues](https://github.com/tasosbeast/Bookish/issues) hold the backlog and current task. Keep one product task in progress; its issue names the owner, next action, acceptance criteria, and any blocker. Update that issue instead of creating parallel status reports.
- `PLAN.md` holds milestones, `SPEC.md` product contracts, and `AGENTS.md` engineering rules. `TODO.md` is a historical record, not a second queue.
- Pull requests hold the diff, exact candidate, review, QA and CI evidence. Slack is for a handoff, blocker or completion link, not an approval relay or a second backlog.

## Default path

1. The project lead chooses the priority and authorizes routine, reversible work. The technical lead names one implementer. The issue is the handoff; do not wait for another owner approval within the agreed scope or for an acknowledgement from every specialist.
2. The implementer works on a dedicated branch or isolated workspace and runs focused checks. No direct edits to `main`.
3. For docs, copy, isolated presentation and other low-risk work, one independent reviewer checks the final diff and focused evidence. No separate QA handoff or repeated green CI unless the candidate changed or a specific gap warrants it.
4. For auth, security, database changes, infrastructure and production releases, require independent review and any separate runtime QA warranted by the risk, with isolated data and the applicable CI. For a change requiring separate QA, review precedes final QA. Record evidence against the exact head SHA and base; a changed candidate requires fresh evidence for affected guarantees. Builders never approve their own work.
5. The project lead verifies the result and updates the same issue. Retain the evidence and any unique work or rollback target when cleaning up branches.

Additional specialists join only when a specific risk or decision requires them. Coordination, checking and recordkeeping are not separate mandatory handoffs.

## Owner gates that remain

Obtain explicit owner approval for merge to `main`, staging or production deployment, production access or data changes, schema changes or migrations, permissions or credentials, costs, significant product or architecture changes, serious security risks and irreversible actions. Treat merge and deployment as separate gates unless both were explicitly approved for the exact candidate.

Catalog artifact preparation and offline validation do not authorize any database connection or import. The catalog implementer does not access production. An actual production import requires a separate authorized execution path with target, expected impact and rollback verified.
