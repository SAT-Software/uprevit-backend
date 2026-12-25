# uprevit-backend

Serverless backend for Uprevit, built with AWS SAM, AWS Lambda, API Gateway, MongoDB, Cognito, S3, and SQS.

The main infrastructure entrypoint is `template.yaml`, and the application code lives under `src/`.

## Current Release

**0.16.5** keeps removed members inactive until an admin invites them again.

See [CHANGELOG.md](./CHANGELOG.md) for the full release notes. Use it with the `0.16.5` UI release.

## Environment Variables

For local SAM development, put runtime environment variable names in `env.json` and pass that file with `--env-vars`.

Start from `env.example.json`, then create your local ignored `env.json` with real values.

The required runtime keys are:

- `MONGODB_URI`: The MongoDB connection string
- `DB_NAME`: The MongoDB database name
- `USER_POOL_ID`: The Cognito User Pool ID
- `CLIENT_ID`: The Cognito App Client ID
- `UPLOADS_BUCKET`: The S3 bucket used for uploaded files
- `EXPORTS_BUCKET`: The S3 bucket used for generated exports
- `DOCUMENTATION_FILES_BUCKET`: The S3 bucket for documentation media (`uprevit-documentation-files`)
- `DOCS_VIDEO_URL_EXPIRES_IN_SECONDS`: Signed URL lifetime in seconds (default `86400` when using CloudFront)

Documentation video CloudFront signing (on `GetDocumentationVideoSignedUrlFunction` only, or in GitHub for deploy):

- `DOCUMENTATION_CLOUDFRONT_DOMAIN`: e.g. `d123.cloudfront.net`
- `DOCUMENTATION_CLOUDFRONT_KEY_PAIR_ID`: from CloudFront key management
- `DOCUMENTATION_CLOUDFRONT_PRIVATE_KEY`: PEM private key (`env.json` locally — do not commit; deployed Lambdas load the PEM from SSM at runtime using `DOCUMENTATION_CLOUDFRONT_PRIVATE_KEY_PARAM`)
- `EXPORT_JOB_QUEUE_URL`: The SQS queue URL used by export jobs

Support functions (PostHog Support, screenshots and reviewer access) use `SUPPORT_ATTACHMENTS_BUCKET`, `POSTHOG_SUPPORT_SECRET_PARAM` and `SUPPORT_REVIEWER_EMAILS_PARAM`. See [SUPPORT.md](SUPPORT.md) for setup.

AWS SAM `--env-vars` expects Lambda environment variable names, not CloudFormation parameter names like `MongoDbUri` or `UserPoolId`.
The local helper script normalizes your ignored `env.json` into `.sam-local-env.json` before startup.

## Production Deployment

Production deployment is handled by GitHub Actions, not by running `sam deploy --guided` manually.

Branch to environment mapping:

- `develop` -> GitHub environment `develop`
- `demo` -> GitHub environment `demo`
- `main` -> GitHub environment `prod`

Release branches (for example `release/x.y.z`) do not trigger deployment. Deployments happen when the release is merged to `main` (prod) or back to `develop` (develop).

The deploy workflow reads non-secret configuration from GitHub environment variables. It loads `MONGODB_URI` from AWS Systems Manager Parameter Store using `MONGODB_URI_PARAM`, and passes `DOCUMENTATION_CLOUDFRONT_PRIVATE_KEY_PARAM` (the SSM path for the CloudFront signing PEM) so the documentation video Lambda can load the key at runtime.

After a successful deploy, the backend API base URL comes from the CloudFormation stack output `ApiBaseUrl`. That is the base URL the frontend should use for production.

## Local Development

To run the application locally:

1. Install dependencies:
   ```bash
   cd src
   npm install
   ```

2. For live code sync during development, use the root dev script:
   ```bash
   npm run dev
   ```

   This script uses `sam sync --code --watch --build-in-source` for Lambda code changes.

   For template changes such as new routes or environment variables, run a one-shot infrastructure sync:
   ```bash
   npm run dev:infra
   ```

   Infrastructure sync installs `src` dependencies first, then builds in source with `src/Makefile`, so it never copies or changes `src/node_modules`. Use `npm run dev:infra:watch` only when you intentionally need to watch template changes.

   Make sure your local AWS SAM CLI version is `>= 1.104.0` before running these commands.

3. Build and run with SAM:
   ```bash
    cp env.example.json env.json
    npm run start:local
    ```

   If you are using built artifacts:

   ```bash
   cd src
   npm run start:local:build
   ```

## Release Flow

Recommended release flow:

1. Cut `release/x.y.z` from the latest `develop` and finalize release changes (pushes to the release branch do not deploy)
2. Merge the release branch into `main`
3. Let GitHub Actions deploy `main` to the `prod` environment
4. Verify the deployed API and stack outputs
5. In every release, run `MONGODB_URI=... DB_NAME=... npm --prefix src run ensure:core-indexes -- --dry-run` with the prod values, and again with the demo values after `demo` deploys. Expect `Missing 0 indexes.` or only the indexes added in this release; investigate anything else before running it without `--dry-run`
6. Create the release tag
7. Merge `main` back into `develop`

Keep release versions aligned with `../uprevit-ui`, and merge and verify the backend before the UI. For this release, use `release/0.16.5` and create the `v0.16.5` tag after production verification. After `main` deploys, fast-forward `demo` to the same `main` commit so both environments run the same SHA.

### 0.16.5 release steps

No data migration, new index, variable, permission or Cognito step is required. Run the index check in step 5 and expect `Missing 0 indexes.`

### 0.16.4 release steps

No data migration, new index, variable or permission is required. Run the index check in step 5 and expect `Missing 0 indexes.`

### 0.16.3 release steps

No data migration, new index, variable or permission is required. Run the index check in step 5 and expect `Missing 0 indexes.`

### 0.16.2 release steps

No data migration, new index, variable or permission is required. Run the index check in step 5 and expect `Missing 0 indexes.`

### 0.16.1 release steps

No data migration, new index, variable or permission is required. Run the index check in step 5 and expect `Missing 0 indexes.`

### 0.16.0 release steps

No data migration, new index, variable or permission is required. Run the index check in step 5 and expect `Missing 0 indexes.`

### 0.15.0 release steps

1. Before deploying to production, run the read-only check with that environment's `MONGODB_URI` and `DB_NAME`: `npm --prefix src run check:source-file-keys`. Continue only if `duplicateKeys` is 0, because the core index step needs unique keys. Files counted under `foreignPrefix`, `outsideSourceFilesPrefix` or `urlOnly` are not changed by this release, but the daily job never removes them once they are deleted.
2. After the backend deploys to an environment and before its UI, run `npm --prefix src run ensure:core-indexes -- --dry-run`, check the output, run it without `--dry-run`, then run the dry run again and expect 0 missing indexes.
3. No data migration is required. The daily removal job runs at 01:15 UTC and has nothing to remove until 31 days after the first deletion.
4. If you roll the backend back, deleted source files stay hidden but count toward storage and appear in workspace exports again until this release is redeployed.

### 0.14.0 release steps

1. Before deploying an environment with Chargebee settings, verify that its site has the `storage_gb_month` meter and that `CHARGEBEE_SSO_ADDON_ITEM_PRICE_ID_MONTHLY` is the per-person SSO price. Environments without Chargebee settings record storage readings but send nothing.
2. Check that the exports bucket has the one-day expiration and one-day incomplete multipart upload rules.
3. No migration is required. New indexes are created on first use, and the first storage reading runs at 23:45 UTC. Until then, storage usage counts every recorded upload.
4. Optionally, review `npm --prefix src run clear:unsynced-upload-usage -- --dry-run` to clear the Chargebee status on old upload events. These events are no longer sent, even if the script is not run.

### 0.13.0 release steps

1. Before deployment, verify the monthly Chargebee catalog, webhook credentials and monthly seat, Approver and SSO item price IDs. Reconcile any annual subscriptions in Chargebee separately. Upload usage is now sent as `uploads` in GB instead of `upload_mb`, so switch the Chargebee uploads meter to the new property in the same deployment.
2. Check the [offboarding configuration](./docs/offboarding.md#configuration-and-verification) and verify the deploy role can sync Cognito branding and update the pool's existing CustomMessage Lambda. Refresh token rotation is separate from deployment.
3. After deploying the backend, verify the target database and review `npm --prefix src run migrate:billing-cadence-monthly -- --dry-run`. This migration updates billing accounts and local mirrors, not Chargebee subscriptions.
4. If historical usage needs correction, review `npm --prefix src run requeue:chargebee-usage-sync -- --dry-run` against Chargebee records before requeuing anything. Neither script runs automatically. Linking a subscription and the platform-admin retry-all action skip events that need manual correction; after reconciling, retry those one at a time or with the requeue script.

### 0.12.0 release steps

After the `0.12.0` backend deploys to an environment, rehearse each index or migration script against its database with `--dry-run` first, check the output, then run it without `--dry-run`:

1. `MONGODB_URI=... DB_NAME=... npm --prefix src run ensure:core-indexes -- --dry-run`
2. `MONGODB_URI=... DB_NAME=... npm --prefix src run ensure:search-indexes -- --dry-run`
3. `MONGODB_URI=... DB_NAME=... npm --prefix src run migrate:retention-indexes -- --dry-run`
4. `MONGODB_URI=... DB_NAME=... UPLOADS_BUCKET=... AWS_PROFILE=... npm --prefix src run migrate:legacy-product-images -- --dry-run`

Existing databases need the product lifecycle migration (`src/scripts/migrateProductLifecycle.ts`) and Product Owner backfill (`src/scripts/backfillProductOwners.ts`). Rehearse both on dev with `--dry-run` first and verify their counts. The lifecycle migration maps legacy Submitted versions to Released or Obsolete and separates archiving from status; the owner backfill preserves existing owners and fills missing ones from the creator or an active workspace admin.

### 0.10.0 release steps

After the `0.10.0` backend deploys to an environment, run each script against its database with `--dry-run` first, check the output, then run it again without `--dry-run`. Both are safe to rerun.

1. `MONGODB_URI=... DB_NAME=... npm --prefix src run ensure:core-indexes -- --dry-run` (needs `0.10.1` or later on databases missing a collection)
2. `MONGODB_URI=... DB_NAME=... npm --prefix src run migrate:bookmarks-latest-version -- --dry-run`
3. Create a new API Gateway deployment of the `Prod` stage once so response compression takes effect.

### 0.8.0 data migrations

`migrate:workflow-release` runs the lifecycle migration and then the owner backfill on one deployed environment. It reads the MongoDB URI from that environment's SSM parameter, never prints it, and plans only unless `--apply` repeats the database name. It stops if `MONGODB_URI` is set, if `DB_NAME` names another database, or if the SSM URI names another database. Before connecting, on every plan and apply, it checks with the AWS CLI that the deployed stack's Lambda uses the same URI and database, so every run, not only one against an empty database, needs credentials that can read the SSM parameter and the AWS CLI with CloudFormation `DescribeStackResources` and Lambda `GetFunctionConfiguration` read access. When the target database has no products, it also checks that the cluster has no database differing only by case, then reports zero updates; otherwise it stops. Both steps only change versions that still need them, so a second run reports zero lifecycle updates and only the owner backfills still pending, such as products it could not resolve.

| Target | Branch | Stack | Database | SSM parameter |
|---|---|---|---|---|
| `prod` | `main` | `uprevit-prod` | `Uprevit-prod` | `/uprevit/prod/backend/MONGODB_URI` |
| `demo` | `demo` | `uprevit-stage` | `uprevit-stage` | `/uprevit/stage/backend/MONGODB_URI` |

For each environment, in this order:

1. Let GitHub Actions deploy the `0.8.0` backend to the environment.
2. Plan: `AWS_PROFILE=uprevit-amit npm --prefix src run migrate:workflow-release -- --target prod`
3. Apply straight away, before people edit products: `AWS_PROFILE=uprevit-amit npm --prefix src run migrate:workflow-release -- --target prod --apply Uprevit-prod`
4. Plan again and confirm the lifecycle step reports zero updates and any owner backfills still pending are expected, then release the UI.

For demo, use `--target demo` and `--apply uprevit-stage`. A plan does not write the lifecycle changes, so its owner backfill reads versions before they get a lineage and its owner counts are provisional; `--apply` runs the backfill after the lifecycle migration. Dev already ran the individual scripts (`migrate:product-lifecycle`, `backfill:product-owners`), which still work with `MONGODB_URI` and `DB_NAME`.

## Recent Fixes

- Fixed MongoDB connection issue by removing dotenv dependency and using environment variables directly in Lambda
- Updated SAM template to include required environment variables
- Improved error handling and logging in the Lambda function
- Added local SAM env normalization so ignored `env.json` files are converted to the AWS-documented `--env-vars` format before startup

## Local Build And Test

Build the application with the `sam build` command.

```bash
uprevit-backend$ sam build
```

Install dependencies first with `npm run install:src`. SAM runs `src/Makefile`, which bundles each function with esbuild from `src/node_modules`, and saves the packages in the `.aws-sam/build` folder. When adding a function to `template.yaml`, set `BuildMethod: makefile` in its `Metadata` and add its entry point to `src/Makefile`.

Test a single function by invoking it directly with a test event. An event is a JSON document that represents the input that the function receives from the event source. Test events are included in the `events` folder in this project.

Run functions locally and invoke them with the `sam local invoke` command.

```bash
uprevit-backend$ sam local invoke HealthFunction
```

The SAM CLI can also emulate the application's API. Use `sam local start-api` to run the API locally on port 3000.

```bash
uprevit-backend$ sam local start-api
uprevit-backend$ curl http://localhost:3000/
```

The SAM CLI reads the application template to determine the API's routes and the functions that they invoke. The `Events` property on each function's definition includes the route and method for each path.

```yaml
      Events:
        GetHealth:
          Type: Api
          Properties:
            Path: /health
            Method: get
```

## Infrastructure

The application template uses AWS Serverless Application Model (AWS SAM) to define Lambda functions, API Gateway routes, queues, buckets, and related IAM permissions. For resources not covered by the SAM specification, standard CloudFormation resource types can be used in the same template.

## Fetch, tail, and filter Lambda function logs

To simplify troubleshooting, SAM CLI has a command called `sam logs`. `sam logs` lets you fetch logs generated by your deployed Lambda function from the command line. In addition to printing the logs on the terminal, this command has several nifty features to help you quickly find the bug.

`NOTE`: This command works for all AWS Lambda functions; not just the ones you deploy using SAM.

```bash
uprevit-backend$ sam logs -n HealthFunction --stack-name uprevit-backend --tail
```

You can find more information and examples about filtering Lambda function logs in the [SAM CLI Documentation](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-logging.html).

## Documentation videos

Videos live in the `uprevit-documentation-files` bucket under `videos/<category>/<name>.mp4`. Every stack (test, stage, prod) reads the same bucket and CloudFront distribution, so never overwrite an existing file. Upload a changed video under a new name (`products-intro-v2.mp4`, then `-v3`), and point its key at the new path in `src/config/documentationVideos.ts`. Each stack switches when it is deployed, and the old file stays for rollback.

Export videos as H.264 MP4 with `+faststart` so playback starts before the download finishes. Lay them out in a local folder that mirrors the bucket, then upload them. `--no-overwrite` skips any path that already exists (needs AWS CLI 2.30 or later):

```bash
aws s3 sync ./upload s3://uprevit-documentation-files --exclude "*" --include "videos/*.mp4" \
  --no-overwrite --content-type video/mp4 --cache-control "public, max-age=31536000, immutable" --dryrun
```

Check the dry run lists only new paths, then run it again without `--dryrun`.

### CloudFront signed video URLs

`GET /docs/videos/{videoKey}/signed-url` returns a **CloudFront signed URL** when domain, key pair id, and private key PEM are set.

**GitHub (per environment):** variables `DOCUMENTATION_CLOUDFRONT_DOMAIN`, `DOCUMENTATION_CLOUDFRONT_KEY_PAIR_ID`, and `DOCUMENTATION_CLOUDFRONT_PRIVATE_KEY_PARAM` (SSM Parameter Store path only — not the PEM itself). Store the full private PEM in AWS Systems Manager as a **SecureString** at that path (multiline PEM is fine). The key pair id must be the CloudFront public key ID for the public key generated from that exact private key.

**Local:** copy `GetDocumentationVideoSignedUrlFunction` from `env.example.json` into `env.json` with the same three values.

If those are empty, the API falls back to **S3 presigned GET**.

After deploy, confirm the `.mp4` host is `*.cloudfront.net` in the browser Network tab.

## Unit Tests

Backend tests use Jest from `src/`.

```bash
cd src
npm install
npm run test
```

## Cleanup

To delete a deployed stack, use the AWS CLI. Assuming you used your project name for the stack name, you can run the following:

```bash
sam delete --stack-name uprevit-backend
```
