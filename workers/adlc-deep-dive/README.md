# ADLC deep dive worker

Runs the ADLC engine for the Concierge ticket panel "Deep Dive from code". The cockpit records
what a person asked for (`ticket_code_dives.pending_action`); this worker claims it, runs that one
step with the engine's own commands, and writes the result to `ticket_code_dive_events`. Gate
decisions are made by the assigned person in the cockpit (checked by `code_dive_decide`); the
worker only applies them.

## Render
Background worker, Docker, this folder. A disk at `/data` keeps the engine's state.

| Setting | Value |
|---|---|
| `SUPABASE_URL` | the cockpit's project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | service role key (secret) |
| `ANTHROPIC_API_KEY` | model key (secret) |
| `ADLC_ENGINE_TOKEN` | read-only token for `Simpliigence/adlc-accelerator` (secret) |
| `ADLC_ENGINE_REF` | engine branch or tag, default `main` |
| `SANDBOX_PUSH_TOKEN` | sandbox repos only: read them for analysis, push the fix branch and open its pull request, run the sandbox deploy Action (Contents, Pull requests, Actions, Workflows: read and write) |
| `PROD_REPO_TOKEN` | production repos only: read them for analysis, the release branch and pull request, run the production Action (Contents, Pull requests, Actions, Workflows: read and write) |
| `PROD_MODE` | `off` (default): the worker touches no production org. `check`: it may read the released components and run the check-only validation in production (nothing changes). `deploy`: it may also deploy and roll back, after a person approves on the ticket |
| `CODE_REPO_TOKEN` | optional. Not needed for support tickets. Fallback reader if one of the two above is missing, and the reader for the older incident/project repos |

## Rules the worker keeps
- Code comes from the account's repos (`concierge_accounts.prod_repo_url`, `sandbox_repo_url`)
  unless a zip or incident repository is given: production is analysed and sandbox is compared
  with it (drift is listed on the dive for the reviewer); with no production repo, sandbox is
  analysed alone. The commit each repo was read at is kept (`prod_commit`, `sandbox_commit`).
- A support ticket's fix is built by the engine's developer agent (Claude Code, file tools only) and
  pushed only to a branch of the sandbox repo, with a draft pull request. Never to production, and
  not while sandbox has drifted from production. The engine's independent review then reads it,
  and the reviewer decides the fix review in the cockpit.
- Drift sync (`drift.py`): when no ticket step waits, the worker takes the next comparison or sync asked
  for on the account page or a ticket. A comparison lists every component that differs, with a comment. A
  sync deploys the picked production versions to the sandbox, never the other way: the sandbox is read
  first (`adlc-sandbox-read.yml`), then validated, then deployed. Only people in `concierge_drift_syncers`
  can start one.
- A client's code goes to the model only when the account's written consent is recorded
  (`concierge_accounts.dd_consent_*`); a demo account (name ending "-demo") is exempt.
- No word-by-word code search: the incident is judged as written; impact uses the names the
  architect / tech lead gives.
- The BA's context goes into the incident; the architect's goes into a field the design reads,
  so it does not change what the BA approved.
