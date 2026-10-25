// Applies pending migrations/NNN_*.sql files through the RDS Data API, each in
// its own transaction, recording them in schema_migrations.
//
// Usage (values come from `terraform output` in receiptvault-infra):
//   AWS_PROFILE=receiptvault DB_CLUSTER_ARN=... DB_SECRET_ARN=... npm run migrate
//   npm run migrate -- --dry-run     # list pending migrations without applying
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Db, dbConfigFromEnv, param } from "../src/lib/db.ts";
import { splitSql } from "./splitSql.ts";

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../migrations");
const dryRun = process.argv.includes("--dry-run");

const db = new Db(dbConfigFromEnv());

await db.query(`
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version     text PRIMARY KEY,
    applied_at  timestamptz NOT NULL DEFAULT now()
  )`);

const applied = new Set(
  (await db.query<{ version: string }>("SELECT version FROM schema_migrations")).map(
    (r) => r.version,
  ),
);

const files = (await readdir(MIGRATIONS_DIR)).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
const pending = files.filter((f) => !applied.has(path.basename(f, ".sql")));

if (pending.length === 0) {
  console.log("Database is up to date.");
  process.exit(0);
}

for (const file of pending) {
  const version = path.basename(file, ".sql");
  const statements = splitSql(await readFile(path.join(MIGRATIONS_DIR, file), "utf8"));

  if (dryRun) {
    console.log(`pending: ${version} (${statements.length} statements)`);
    continue;
  }

  process.stdout.write(`applying ${version} ... `);
  await db.transaction(async (tx) => {
    for (const sql of statements) await db.query(sql, [], tx);
    await db.query(
      "INSERT INTO schema_migrations (version) VALUES (:version)",
      [param.text("version", version)],
      tx,
    );
  });
  console.log("done");
}
