# Setup guide

Each deployment runs one GitHub App with a Cloudflare Worker, queues, and D1 database serving every installed repository. Requires Node.js 26, a Cloudflare account, and a domain on Cloudflare for your webhook.

> [!IMPORTANT]
> This repository is configured for `quick-cla.dio-az.dev` and names Diogo Azevedo as data controller in `public/privacy.html`. Before deploying your own instance, replace the D1 database ID, domain, `BOT_LOGIN`, `PRIVACY_NOTICE_URL`, `public/privacy.html`, and the `production` URL in `.github/workflows/main.yml`, and review `ALLOWLIST`.

## 1. Create the database and queues

Install the pinned Wrangler and create the D1 database and queues:

```sh
npm ci
npx wrangler d1 create quick-cla
npx wrangler queues create quick-cla
npx wrangler queues create quick-cla-dlq
```

> [!IMPORTANT]
> Cloudflare sets resource jurisdiction at creation. Pass `--jurisdiction <region>`, such as `eu`, to pin D1 and Queues to a region.

Put the database ID in `d1_databases[0].database_id` in `wrangler.jsonc` and run the migrations:

```sh
npm run db:migrate
```

## 2. Create the GitHub App

Open **Settings → Developer settings → GitHub Apps → New GitHub App**:

- **Webhook URL:** `https://<your-domain>/webhook` (active)
- **Webhook secret:** random value (`openssl rand -hex 32`)
- **Permissions:** Checks (`Read and write`), Contents (`Read-only`), Issues (`Read-only`), Pull requests (`Read and write`)
- **Events:** Check run, Check suite, Issue comment, Pull request, Push
- **Installation:** Only on this account

Note the Client ID, generate a private key (`.pem`), and install the app on the repositories you want checked.

## 3. Configure and deploy

1. In `wrangler.jsonc`, set `route.pattern` to your domain (`custom_domain: true`).
2. In `src/cla.ts`, set `BOT_LOGIN` to `<your-app-slug>[bot]` so Quick CLA finds its status comment.
3. Replace `public/privacy.html` and `PRIVACY_NOTICE_URL`, or remove `build` and `assets` from `wrangler.jsonc` and unset `PRIVACY_NOTICE_URL`.
4. Deploy and set the three required secrets:

```sh
npx wrangler deploy
npx wrangler secret put GITHUB_APP_CLIENT_ID
npx wrangler secret put GITHUB_APP_PRIVATE_KEY < private-key.pem
npx wrangler secret put GITHUB_WEBHOOK_SECRET
```

Optional Worker variables in `wrangler.jsonc`:

| Variable             | Purpose                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `ALLOWLIST`          | Comma-separated GitHub user IDs exempt under the [maintainer rules](../README.md#for-maintainers) |
| `PRIVACY_NOTICE_URL` | Privacy notice URL linked from checks and replies                                                 |
| `LOG_LEVEL`          | Minimum log level (defaults to `Info`)                                                            |

In the GitHub App's **Advanced → Recent Deliveries**, redeliver `ping` and expect a green delivery.

For CI deploys via [`.github/workflows/main.yml`](../.github/workflows/main.yml), update the `production` environment URL and add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as secrets on the `production` environment.

## 4. Enable a repository

1. Add `CLA.md` to the root of the default branch. Quick CLA checks open pull requests when `CLA.md` is added or edited. If `CLA.md` was already present before installation, Quick CLA checks an open pull request on its next commit, edit, or reopen.
2. Require `CLA Signed` in the repository's ruleset and pin its source to your Quick CLA app.

> [!IMPORTANT]
> When `CLA.md` changes, earlier passing checks still satisfy the ruleset until the queued re-checks finish. Removing `CLA.md` or changing the default branch doesn't queue re-checks, and a required check that never reports blocks every merge.

## Backups and limits

- **Backups:** D1 Time Travel covers recent states within your plan's [recovery window](https://developers.cloudflare.com/d1/reference/time-travel/). Export snapshots with `npx wrangler d1 export quick-cla --remote --output=backup.sql`. Restoring an older backup brings back rows deleted after it was taken.
- **Verified commits:** GitHub-verified commits signed with the author's key need no authorship confirmation. GitHub web-UI commits (`web-flow`, including **Update branch**) are signed by GitHub as committer, not the author's key, so they don't count as author-verified.
- **PR-branch write access:** Quick CLA treats the pull request author as vouching for commits attributed to them on that pull request. Collaborators with push access to that branch can push commits attributed to the pull request author.
- **Shared head SHA:** Pull requests with the same head SHA share one `CLA Signed` result, so the latest evaluation wins.
- **Forks and merge queues:** Click **Re-run** on `CLA Signed` itself for fork pull requests. Quick CLA evaluates pull requests only, so don't require `CLA Signed` in a merge queue.
- **Dead-letter queue:** Monitor webhook deliveries and `quick-cla-dlq`. **Re-run** re-evaluates a pull request but can't record a signature. For a lost signing job, the contributor reposts the line.

## Data handling

While evaluating a pull request, Quick CLA reads GitHub user IDs, logins, commit signature metadata, and pull request comments. Status comments and check summaries publish check results, pending logins, and commit links for unlinked authors. Ledger rows stay in D1 until removed manually (see [Provenance and audit](./audit.md)).

Worker execution, logs, and traces run globally even when D1 and Queues use `--jurisdiction`.
