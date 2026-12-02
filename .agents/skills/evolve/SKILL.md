---
name: evolve
description: >-
  Triage surfaced agy-fast evolution feedback from .agy-fast/feedback-store.json
  and feedback.md, dismiss unwanted suggestions permanently, implement approved
  improvements with tests, reinstall the plugin, and mark items resolved.
---

# agy-fast Evolution Loop (`/evolve`)

Use this workflow inside `g:\AI\agy-fast` to turn real cross-workspace usage telemetry and qualitative ideas into concrete plugin improvements while keeping noise permanently silenced.

## Procedure

1. **Inspect the queue**:
   - Run `node dist/mcp-server.mjs --cli feedback list --all` (and read `feedback.md` if present).
   - Prioritize in order: **Regressions** → **High-Priority & Ideas** → **Recurring Friction (>= 2 sessions)**.
   - If there are 0 surfaced items, report that the queue is clean (mentioning any below-threshold `watching` count) and stop.

2. **Triage with the user**:
   - Present each surfaced item concisely: ID, signature, hit/session count, sanitized evidence, and a brief root-cause / fix proposal.
   - Ask the user for each item (or a quick batch decision) whether to:
     - **Implement** now
     - **Dismiss** permanently (capture a short `--reason` so future sessions never re-suggest it)
     - **Defer** for later

3. **Apply dismissals immediately**:
   - For every dismissed item, run:
     ```bash
     node dist/mcp-server.mjs --cli feedback dismiss <id> --reason "<concise reason>"
     ```

4. **Implement approved items**:
   - Edit `src/` (and `rules/AGENTS.md` / `hooks.json` as appropriate) with targeted unit tests in `test/`.
   - Verify with:
     ```bash
     npm run typecheck && npm test && npm run install:plugin
     ```
   - Never mark an item resolved until typecheck, tests, and plugin reinstall all pass.

5. **Mark resolved**:
   - Capture the commit SHA (or `"local"` if uncommitted) and run:
     ```bash
     node dist/mcp-server.mjs --cli feedback resolve <id> --commit <sha>
     ```
   - Resolved items automatically reopen as `[REGRESSION]` if their signature ever fires again later.

6. **Verify clean state**:
   - Run `node dist/mcp-server.mjs --cli feedback status` and summarize what was implemented, dismissed, or deferred.
