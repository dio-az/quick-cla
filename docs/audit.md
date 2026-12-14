# Provenance and audit

Quick CLA stores signatures in an append-only D1 ledger (`cla_events`) linked to `CLA.md` snapshots (`agreements`). See [`migrations/`](../migrations/) for the SQL schema.

## Chain of evidence

- **Pinned agreement text:** Quick CLA reads `CLA.md` from the latest default-branch commit that touched it, hashes the raw bytes with SHA-256, and links to that commit in the status comment. On the first signature for a hash, Quick CLA snapshots the exact `CLA.md` text in `agreements`.
- **Explicit signature:** Quick CLA records a `granted` row only from a new, unedited personal comment by a listed, non-exempt author on an open pull request, ignoring bots and GitHub Apps. The comment must match the full SHA-256 signing phrase.
- **Permanent IDs:** Quick CLA stores each event under `scope` (`repo:<repository ID>`) and `github_user_id`, so signatures survive account and repository renames or transfers. Each `granted` row also records `pull_request`, `comment_id`, trimmed `comment_body`, `occurred_at`, and `recorded_at`.
- **Third-party commits:** For unverified commits in another author's pull request, the attributed author must push GitHub-verified commits or post an unedited personal confirmation naming the current head commit. Signing does not confirm authorship.

## Grant resolution

`cla_events` is append-only. Triggers block `UPDATE` and `INSERT OR REPLACE` on `agreements` and `cla_events`, leaving `DELETE` for manual erasure. Manual revocations append a `'revoked'` row stamped with the current UTC time rather than altering earlier grants. Because writing directly to D1 queues no check, operators must also re-run affected open pull requests. For each `(scope, github_user_id, cla_sha256)`, the highest `seq` determines active coverage.

## Auditing a past pull request

To verify signatures for a past pull request, combine:

1. An archived D1 export, replaying `cla_events` by `seq` up to the pull request's merge time using `recorded_at`.
2. A byte-for-byte SHA-256 check of the stored `CLA.md` snapshot against `cla_sha256`.
3. GitHub's commit, pull request, and comment records.
