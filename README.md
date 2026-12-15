<img src="public/favicon.svg" alt="Quick CLA logo" width="96">

# Quick CLA

CLA checks for GitHub pull requests without workflow files, secrets, or a sign-in page.

Quick CLA adds a `CLA Signed` check to pull requests in repositories you opt in. The check passes once every commit author and co-author has signed the repository's Contributor License Agreement (CLA) and confirmed authorship where required.

## Why Quick CLA

- **One comment to sign.** Contributors post the line Quick CLA shows them, such as `I have read and hereby sign the CLA (sha256 72c852079a66679c9dc9f301ad6752f4a25d4a2eff8d3d59bec511c498b174f6).`
- **Every author covered.** Quick CLA checks commit authors and `Co-authored-by` trailers. A commit GitHub cannot assign to an account fails the check until its author links the email.
- **Versioned agreements.** Signatures pin the exact `CLA.md` text by SHA-256 hash, and the status comment links to that commit. Editing `CLA.md` triggers re-checks for open pull requests.
- **Minimal data.** An append-only ledger stores the contributor's GitHub user ID, signing comment, timestamps, and agreement snapshot. Quick CLA matches contributors by GitHub account ID.
- **One file to opt in.** Adding `CLA.md` on the default branch enables Quick CLA on an installed repository.

## For maintainers

1. Deploy and install your own Quick CLA GitHub App ([setup guide](./docs/setup.md)) on the repositories you want checked.
2. Add `CLA.md` to the root of the default branch. If `CLA.md` already exists, [trigger the first checks](./docs/setup.md#4-enable-a-repository).
3. In the repository's ruleset, require `CLA Signed` and pin its source to your Quick CLA app.

> [!NOTE]
> GitHub user IDs in `ALLOWLIST`, such as the repository owner, Dependabot, Renovate, or AI co-authors, are exempt as co-authors, on GitHub-verified commits, and on pull requests they opened. Click **Re-run** on the check to evaluate a pull request again.

## For contributors

When a pull request needs your signature, Quick CLA posts a comment like this:

> To pass this check, every required commit author and co-author must sign the [Contributor License Agreement](CLA.md).
>
> **Pending signature:** @alice
>
> Contributing on behalf of a company? Confirm you have permission to sign before commenting.
>
> Quick CLA reuses your signature in this repository while this CLA version is current. To sign, comment with the line below:
>
> ```text
> I have read and hereby sign the CLA (sha256 72c852079a66679c9dc9f301ad6752f4a25d4a2eff8d3d59bec511c498b174f6).
> ```

Quick CLA records only new, unedited comments from your account, ignoring bots and GitHub Apps. It records your signature, reacts with 🎉, and updates the check.

- **Unlinked commits:** Add and verify the commit email in GitHub Settings → Emails, or amend the commit to a linked address, then click **Re-run**.
- **Authorship confirmation:** For unverified commits in another author's pull request, post the confirmation line Quick CLA shows or push GitHub-verified signed commits. A new commit requires a fresh confirmation.
- **Privacy:** Status comments summarize what Quick CLA stores when you sign and link to the operator's privacy notice when configured.

## Documentation

- [Setup guide](./docs/setup.md): deploy the Worker, create the GitHub App, and enable repositories
- [Provenance and audit](./docs/audit.md): chain of evidence, grant resolution, and auditing past pull requests
