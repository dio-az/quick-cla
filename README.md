<img src="assets/logo.svg" alt="Quick CLA logo" width="96">

# Quick CLA

CLA checks for GitHub pull requests. No workflow files, no secrets, no sign-in page.

Quick CLA adds a `CLA Accepted` check to every pull request in the repositories you opt in. The check passes once every commit author, co-authors included, has accepted the repository's Contributor License Agreement (CLA) with a single comment. Make the check required, and the repository's rules block merging until then.

## Why Quick CLA

- **One comment to accept.** Contributors reply `I have read and accept the CLA.` on the pull request. They visit no website and authorize no app.
- **Every author counts.** Quick CLA reads `Co-authored-by` trailers too. A commit it cannot tie to a GitHub account fails the check until its author links the email.
- **Versioned agreements.** An acceptance applies to the exact `CLA.md` text, identified by its SHA-256 hash, and the status comment links to that version. Edit the CLA, and every open pull request re-checks against the new version.
- **Corporate CLAs.** Record a company's signed agreement and its authorized members once. Their commits from the company's email domains then pass in every repository the agreement lists.
- **Minimal data.** For each acceptance, an append-only ledger keeps the contributor's numeric GitHub user ID, the comment, its time and the agreement's hash. The ledger stores no email addresses, names or IP addresses.
- **One file to opt in.** A `CLA.md` on the default branch turns Quick CLA on. Repositories without one stay untouched.

## For maintainers

1. Install your Quick CLA GitHub App on the repositories you want checked. Each deployment has its own app; see [Run your own](#run-your-own).
2. Add `CLA.md` to the root of the repository's default branch. Quick CLA then checks every open pull request. If the file already exists, [trigger the first checks](./docs/setup.md#4-enable-a-repository).
3. In the repository's ruleset, require the `CLA Accepted` check and pin its source to your Quick CLA app.

Bots and the logins in `ALLOWLIST`, such as the repository owner, need no acceptance as co-authors, or for commits they signed or pull requests they opened. Clicking **Re-run** on the check evaluates a pull request again.

## For contributors

When your pull request needs an acceptance, Quick CLA posts a comment like this:

> Before this pull request can be merged, every commit author (including co-authors) must accept the Contributor License Agreement.
>
> **Pending acceptance:** @alice
>
> Comment on this pull request with:
>
> ```text
> I have read and accept the CLA.
> ```

Post that exact comment yourself; Quick CLA ignores comments that apps post on your behalf. It records your acceptance, reacts with 🎉 and updates the check, which passes once every listed author has accepted. Your acceptance covers all your pull requests in that repository until the CLA changes.

If the comment lists one of your commits as unlinked, add that commit's email to your GitHub account, then click **Re-run** on the check. If it asks you to confirm authorship because someone else opened the pull request, sign your commits or post the acceptance comment on that pull request. The comment's "What we store when you accept" section explains what Quick CLA records about you.

## Run your own

Each Quick CLA deployment is one GitHub App plus a Cloudflare Worker, queue and D1 database, and it serves every repository the app is installed on. You need a Cloudflare account and a domain on Cloudflare for the webhook. The [setup guide](./docs/setup.md) walks you through four steps:

1. Create the database and queues.
2. Create the GitHub App.
3. Configure and deploy the Worker.
4. Enable a repository.

## Documentation

- [Setup guide](./docs/setup.md): GitHub App, D1 and queues, Worker deployment, repository rulesets, corporate CLAs and data protection
- [Ledger and audit](./docs/audit.md): ledger schema and how grants apply
- [Contributing](./CONTRIBUTING.md)
