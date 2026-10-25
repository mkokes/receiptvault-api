// Nightly retention job (EventBridge Scheduler). Deletes receipts that entered
// the archive more than 3 years ago: images first, then rows, so a failure
// leaves rows behind to retry the next night rather than rows pointing at
// missing images. The S3 lifecycle rule (1,125 days) is the backstop.
import { DeleteObjectsCommand, S3Client } from "@aws-sdk/client-s3";
import type { Context } from "aws-lambda";
import { Db, dbConfigFromEnv, param } from "../lib/db.ts";
import { requireEnv } from "../lib/env.ts";

/** Receipts per round; their images fit in one DeleteObjects call (max 1,000 keys). */
const BATCH_RECEIPTS = 100;
const MIN_TIME_LEFT_MS = 30_000;

const db = new Db(dbConfigFromEnv());
const s3 = new S3Client({});
const bucket = requireEnv("RECEIPTS_BUCKET");

export async function handler(_event: unknown, context: Context): Promise<{ deleted: number }> {
  let deleted = 0;
  // Receipts whose images failed to delete this run; skipped so the loop ends.
  const skipped = new Set<string>();

  while (context.getRemainingTimeInMillis() > MIN_TIME_LEFT_MS) {
    const rows = await db.query<{ id: string; image_keys: string | null }>(
      `SELECT r.id, string_agg(i.image_key, ',') AS image_keys
       FROM receipts r LEFT JOIN receipt_images i ON i.receipt_id = r.id
       WHERE r.created_at < now() - interval '3 years'
         AND NOT (r.id = ANY(string_to_array(:skip, ',')::uuid[]))
       GROUP BY r.id
       ORDER BY min(r.created_at)
       LIMIT ${BATCH_RECEIPTS}`,
      [param.text("skip", [...skipped].join(","))],
    );
    if (rows.length === 0) break;

    const keyOwner = new Map<string, string>();
    for (const row of rows) {
      for (const key of row.image_keys?.split(",") ?? []) keyOwner.set(key, row.id);
    }

    if (keyOwner.size) {
      const result = await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: [...keyOwner.keys()].map((Key) => ({ Key })), Quiet: true },
        }),
      );
      for (const error of result.Errors ?? []) {
        console.error("Image delete failed", error.Key, error.Code, error.Message);
        const owner = error.Key && keyOwner.get(error.Key);
        if (owner) skipped.add(owner);
      }
    }

    const ids = rows.map((r) => r.id).filter((id) => !skipped.has(id));
    if (ids.length) {
      await db.query(
        "DELETE FROM receipts WHERE id = ANY(string_to_array(:ids, ',')::uuid[])",
        [param.text("ids", ids.join(","))],
      );
      deleted += ids.length;
    }
  }

  console.log("Retention run complete", { deleted, skipped: skipped.size });
  return { deleted };
}
