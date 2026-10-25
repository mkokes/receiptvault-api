# receiptvault-api

Lambdas, SQL migrations, and the OpenAPI contract for ReceiptVault. See `../SPEC.md` for the full design.

## Layout

```text
openapi.yaml        API contract; receiptvault-web generates its client types from this
migrations/         NNN_name.sql, applied in order through the RDS Data API
scripts/migrate.ts  migration runner
src/handlers/       one file per Lambda; each builds to dist/<name>/index.mjs
src/lib/            shared code (Data API wrapper, ...)
```

## Lambdas

| Handler | Trigger | Environment | IAM needs |
| --- | --- | --- | --- |
| `api` | HTTP API, all routes (JWT authorizer) | `DB_*`, `RECEIPTS_BUCKET`, `WORKER_FUNCTION_NAME`, `USER_POOL_ID`, `ALLOWED_EMAILS` | Data API + secret; S3 Get/Put/Delete on `receipts/*` (HeadObject uses GetObject); `lambda:InvokeFunction` on worker; `cognito-idp:AdminGetUser` |
| `worker` | Async invoke from `api`, `{ receiptId }`; 60 s timeout, 0 retries | `DB_*`, `RECEIPTS_BUCKET` | Data API + secret; `textract:AnalyzeExpense`; S3 Get on `receipts/*` (Textract reads the image as the caller) |
| `retention` | EventBridge Scheduler, nightly | `DB_*`, `RECEIPTS_BUCKET` | Data API + secret; S3 Delete on `receipts/*` |
| `preSignUp` | Cognito pre-sign-up trigger | `ALLOWED_EMAILS` | `cognito-idp:ListUsers`, `AdminCreateUser`, `AdminLinkProviderForUser` |

`DB_*` is `DB_CLUSTER_ARN`, `DB_SECRET_ARN`, and optionally `DB_NAME` (default `receiptvault`). `ALLOWED_EMAILS` is a comma-separated list. Set `NODE_OPTIONS=--enable-source-maps` for readable stack traces. Runtime: `nodejs24.x`, handler `index.handler`.

Users are created on their first API call in the single household seeded by migration 002.

## Commands

```sh
npm install
npm run check          # typecheck, unit tests, OpenAPI lint
npm run build          # bundle Lambdas into dist/ for receiptvault-infra to zip
```

## Migrations

Run migrations before deploying Lambdas that depend on them. Take the values from `terraform output` in receiptvault-infra:

```sh
export AWS_PROFILE=receiptvault
export DB_CLUSTER_ARN=arn:aws:rds:us-east-1:...:cluster:receiptvault
export DB_SECRET_ARN=arn:aws:secretsmanager:us-east-1:...:secret:...
npm run migrate -- --dry-run   # list pending
npm run migrate
```

Each migration file runs in its own transaction and is recorded in `schema_migrations`. If Aurora is paused, the first call waits while it resumes (about 15 seconds).

## Deploy order

1. `npm run build` here
2. `npm run migrate` if there are new migrations
3. `terraform apply` in receiptvault-infra (reads `../receiptvault-api/dist`)
