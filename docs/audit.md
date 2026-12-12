# Ledger and audit

To audit a past pull request, combine the ledger's grants and revocations with GitHub's records and, for corporate coverage, the signed agreement and its historical scope.

## Tables

[`migrations/0001_init.sql`](../migrations/0001_init.sql) defines the tables. SQLite triggers reject updates and deletes on `agreements` and `cla_events`.

### `agreements`

When Quick CLA records an individual acceptance, it saves the `CLA.md` text as `content`, keyed by its lowercase hex SHA-256 (`cla_sha256`). `first_seen_at` holds that comment's timestamp for the first snapshot of that hash. A corporate record alone does not add a snapshot. To verify a snapshot, hash its `content` and compare the result with `cla_sha256`.

### `cla_events`

Each row has a sequence number (`seq`), an `action` (`granted` or `revoked`), a `scope`, a numeric `github_user_id`, a `cla_sha256`, and an `occurred_at` timestamp. The scope is `repo:<repository-id>` for an individual CLA or `ccla:<entity-slug>` for corporate membership. `gh api repositories/<repository-id> --jq .full_name` prints a repository's current name. An individual acceptance also stores `pull_request`, `comment_id`, and `accepted_text`, which lead back to the original comment if it still exists on GitHub.

### `ccla_records`

Each company has one row keyed by `entity_slug`, with `entity_name`, `cla_sha256`, the signed PDF's `document_sha256`, `repositories_json`, and `corporate_domains_json`. When you update a row, keep earlier signed PDFs and their historical repository and domain lists.

## How grants apply

For each `(scope, github_user_id, cla_sha256)`, the row with the highest `seq` determines whether the grant is active. To estimate past coverage, keep the rows whose `unixepoch(occurred_at, 'subsec')` falls at or before the cutoff, then replay them in `seq` order. Acceptance rows use the comment's creation time. Manual rows use operator-supplied timestamps.

Quick CLA records an individual grant from a personal acceptance comment by a listed, non-exempt author on the pull request. Its timestamp must be at or after the committer time of the default-branch commit that last touched `CLA.md`. The grant follows the repository ID through renames and transfers.

A corporate agreement covers an author on a pull request only if all four conditions hold:

1. Its `cla_sha256` matches `CLA.md` on the default branch.
2. Its repository list includes `owner/repo` or `"*"`.
3. The author has an active grant for that company and agreement version.
4. Every commit email Quick CLA checks for the author uses a domain on the agreement's list.

An active grant does not replace authorship confirmation when the check requires it.
