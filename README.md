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
