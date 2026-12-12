# Setup guide

To run Quick CLA, you need Node.js 26, a Cloudflare account, and a domain on Cloudflare for your webhook.

## 1. Create the database and queues

Run `npm ci` to install the pinned Wrangler. Create the D1 database and two queues in the EU jurisdiction:

> [!IMPORTANT]
> Cloudflare sets the jurisdiction at creation. To change it later, create new resources.

```sh
npx wrangler d1 create quick-cla --jurisdiction eu
npx wrangler queues create quick-cla --jurisdiction eu
npx wrangler queues create quick-cla-dlq --jurisdiction eu
```

Copy the database ID into `d1_databases[0].database_id` in `wrangler.jsonc`. Then create the tables:

```sh
npm run db:migrate
```

## 2. Create the GitHub App

Open **Settings → Developer settings → GitHub Apps → New GitHub App**.

| Field                                   | Value                                                                                           |
| --------------------------------------- | ----------------------------------------------------------------------------------------------- |
| GitHub App name                         | A unique name such as `Quick CLA`. Its slug (`quick-cla`) gives the bot login `quick-cla[bot]`. |
| Homepage URL                            | <https://github.com/dio-az/quick-cla>                                                           |
| Webhook → Active                        | Checked                                                                                         |
| Webhook URL                             | `https://<your-domain>/webhook`                                                                 |
| Webhook secret                          | A random value from `openssl rand -hex 32`                                                      |
| Where can this GitHub App be installed? | Only on this account                                                                            |

Set these repository permissions:

| Permission    | Access         | Used for                                                           |
| ------------- | -------------- | ------------------------------------------------------------------ |
| Checks        | Read and write | Post `CLA Accepted` and handle Re-run                              |
| Contents      | Read-only      | Read `CLA.md` and its history, receive Push events                 |
| Issues        | Read-only      | Receive Issue comment events                                       |
| Pull requests | Read and write | Read commits and co-authors, post the status comment and reactions |

Select **Issue comment**, **Pull request**, and **Push**. GitHub automatically subscribes the app to **Check run** and **Check suite** when you grant Checks write access.

After creating the app, note its Client ID, generate a private key, and download the `.pem` file. Under **Install App**, select the repositories you want to check. Quick CLA skips repositories without `CLA.md`.

## 3. Configure and deploy the Worker

Set `route.pattern` in `wrangler.jsonc` to your webhook domain. Keep `route.custom_domain` set to `true` so Wrangler binds the domain and provisions its TLS certificate. Replace or remove the bundled `ALLOWLIST` and `PRIVACY_CONTACT` values.

| Binding or variable | Purpose                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB`                | D1 database `quick-cla` for the ledger                                                                                                                              |
| `QUEUE`             | Job queue `quick-cla`. Cloudflare retries retryable jobs up to 5 times before moving them to `quick-cla-dlq`. The Worker drops invalid jobs and permanent failures. |
| `ALLOWLIST`         | Optional comma-separated GitHub logins. The same [exemption rules](../README.md#for-maintainers) apply as for bots.                                                 |
| `PRIVACY_CONTACT`   | Optional contact in the status comment's privacy notice                                                                                                             |
| `LOG_LEVEL`         | Optional minimum log level. Defaults to `Info`. Use `Debug` for troubleshooting, `Warn` for fewer messages, or `None` to disable logging.                           |

> [!WARNING]
> Before deploying, set `BOT_LOGIN` in `src/cla.ts` to `<your-app-slug>[bot]`. A mismatch prevents Quick CLA from finding its status comment. Update the privacy notice in the same file if its EU storage or retention terms differ from yours.

Deploy and set the secrets:

```sh
npx wrangler deploy
npx wrangler secret put GITHUB_APP_CLIENT_ID
npx wrangler secret put GITHUB_APP_PRIVATE_KEY < private-key.pem
npx wrangler secret put GITHUB_WEBHOOK_SECRET
```

| Secret                   | Value                                   |
| ------------------------ | --------------------------------------- |
| `GITHUB_APP_CLIENT_ID`   | Client ID from step 2                   |
| `GITHUB_APP_PRIVATE_KEY` | App private key as PKCS#1 or PKCS#8 PEM |
| `GITHUB_WEBHOOK_SECRET`  | The secret you set on the GitHub App    |

You can also set the secrets under the Worker's **Settings → Variables and Secrets** in Cloudflare.

The Check job runs `npm run check`. When it passes on a push to `main`, the Deploy job applies D1 migrations and deploys the Worker. Set the `production` environment URL in [`.github/workflows/main.yml`](../.github/workflows/main.yml) to your domain. Add these repository secrets:

- `CLOUDFLARE_API_TOKEN`: Edit access to Workers Scripts, D1, and Queues on the account, and Workers Routes and DNS on the zone.
- `CLOUDFLARE_ACCOUNT_ID`: Your Cloudflare account ID.

`POST /webhook` verifies GitHub's HMAC signature before sending jobs to the queue. The Worker returns `404` for other paths and `405` for other methods on `/webhook`. It serves no website, sets no cookies, and runs no OAuth flow.

In the app's **Advanced → Recent Deliveries**, redeliver `ping`. Expect `200 OK` with `{"ok":true,"action":"pong"}`.

## 4. Enable a repository

1. After installing the app, push a UTF-8 `CLA.md` to the root of the default branch. Adding or editing the file triggers checks for all open pull requests.

   If `CLA.md` was already there, Quick CLA has not checked the open pull requests yet. Before you require `CLA Accepted`, edit a pull request's title, or close and reopen it, to check that pull request. To check them all at once, commit a change to `CLA.md`, which counts as a new agreement version.

2. Under **Settings → Rules → Rulesets**, enable **Require status checks to pass** for the branches you protect. Add `CLA Accepted` and choose your Quick CLA app as its source.

> [!WARNING]
> With **Any source**, another app or workflow can satisfy the rule with a check named `CLA Accepted`.

For verified upstream ports, an admin can use a ruleset bypass if original authors cannot accept your CLA.

To opt out, remove the required check before deleting `CLA.md`. Otherwise the ruleset waits for a check that Quick CLA no longer posts.

## Corporate CLAs and revocations

Keep signed corporate agreements private. D1 stores their metadata and membership events.

> [!CAUTION]
> Use non-empty strings for every entry in `repositories_json` and `corporate_domains_json`. Invalid entries stop checks that load that CLA version until you fix the row.

1. Hash the CLA and the signed PDF:
   ```sh
   shasum -a 256 CLA.md executed-agreement.pdf
   ```
2. Add the agreement to `ccla_records`. Use `repositories_json = '["*"]'` only if the signed agreement covers every repository that uses this `CLA.md`.
   ```sh
   npx wrangler d1 execute quick-cla --remote --command "
     INSERT INTO ccla_records (
       entity_slug, entity_name, cla_sha256, document_sha256,
       repositories_json, corporate_domains_json
     ) VALUES (
       'example-corp', 'Example Corp', '<cla_sha256>', '<document_sha256>',
       '[\"<owner>/<repo>\"]', '[\"example.com\"]'
     );
   "
   ```
3. Grant or revoke membership by appending a row to `cla_events`:

   ```sh
   npx wrangler d1 execute quick-cla --remote --command "
     INSERT INTO cla_events (
       action, scope, cla_sha256, github_user_id, occurred_at
     ) VALUES (
       'granted', 'ccla:example-corp', '<cla_sha256>', 12345678, '2026-12-07T00:00:00Z'
     );
   "
   ```

   Use `'revoked'` when a member leaves. For an individual revocation, use `'revoked'` with `scope = 'repo:<repository-id>'`. Get the ID with `gh api repos/<owner>/<repo> --jq .id`.

   Write `occurred_at` in UTC ISO 8601 ending in `Z`. SQLite rejects timestamps that `unixepoch(..., 'subsec')` cannot parse, but accepts offsets and date-only values too.

4. After a manual change, click **Re-run** on `CLA Accepted` for each affected open pull request. Revocation ends the grant for open pull requests on re-evaluation and for future pull requests. The earlier grant stays in the ledger.

## Known limits

- Require signed commits to reduce the risk of backdating. `CLA Accepted` compares the authorship confirmation time with the commit's committer date, not the push time. A backdated commit can pass that comparison.
- Pull requests with the same head SHA share the latest `CLA Accepted` result, even if they target different branches.
- For a fork pull request, click **Re-run** on `CLA Accepted` itself. GitHub omits pull request numbers from **Re-run all** for forks.
- Do not require `CLA Accepted` in a merge queue. Quick CLA does not check merge queue entries, so the queue waits for a result that never arrives.
- After a repository rename, update the `ccla_records` rows if the signed agreements still cover the repository. Individual grants follow the repository ID.

## Data protection

An acceptance record stores the numeric GitHub user ID, repository ID, pull request number, comment ID, acceptance text, timestamp, and CLA hash. It stores no email address, real name, IP address, or login. In GitHub, the status comment and check summary display pending logins and unlinked commit emails. The privacy notice shows `PRIVACY_CONTACT` if set.

Cloudflare acts as the processor under its [Data Processing Addendum](https://www.cloudflare.com/cloudflare-customer-dpa/). D1 and the queues use the jurisdiction you chose at creation (the EU in this guide).

The operator is the data controller. For an operator based in the EU, [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj) Art. 6(1)(b) is the basis for recording acceptances for merged contributions. Art. 17(3)(e) permits retention after an erasure request when needed for legal claims. The operator keeps proof while the project uses the contribution and for 3 years after. Quick CLA does not delete records automatically.

### Backups

D1 Time Travel can restore an earlier state. Export regularly and store the backup privately. D1 blocks queries during export, so run it at a quiet time to limit job retries.

```sh
npx wrangler d1 export quick-cla --remote --output=backup.sql
```
