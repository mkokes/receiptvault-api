// Extraction worker: invoked asynchronously by POST /receipts with { receiptId }.
// Runs Textract AnalyzeExpense on every page in parallel, merges the pages, and
// saves the result as needs_review, or marks the receipt failed. Configured with
// no automatic retries; the user retries failed receipts from the review inbox.
import { AnalyzeExpenseCommand, TextractClient } from "@aws-sdk/client-textract";
import type { Context } from "aws-lambda";
import { Db, dbConfigFromEnv, param } from "../lib/db.ts";
import { requireEnv } from "../lib/env.ts";
import { mergePages, parsePage } from "../lib/extract.ts";
import { replaceLineItems } from "../lib/receipts.ts";

/** Time kept back from the Lambda timeout to record a failure. */
const SAFETY_MARGIN_MS = 5_000;

const db = new Db(dbConfigFromEnv());
const textract = new TextractClient({});
const bucket = requireEnv("RECEIPTS_BUCKET");

export async function handler(event: { receiptId: string }, context: Context): Promise<void> {
  const { receiptId } = event;

  const [receipt] = await db.query<{ status: string }>(
    "SELECT status FROM receipts WHERE id = :id",
    [param.uuid("id", receiptId)],
  );
  if (receipt?.status !== "processing") {
    console.log("Skipping receipt that is not processing", receiptId, receipt?.status);
    return;
  }

  try {
    const images = await db.query<{ page: number; image_key: string }>(
      "SELECT page, image_key FROM receipt_images WHERE receipt_id = :id ORDER BY page",
      [param.uuid("id", receiptId)],
    );
    if (images.length === 0) throw new Error("Receipt has no images");

    const signal = AbortSignal.timeout(
      Math.max(1_000, context.getRemainingTimeInMillis() - SAFETY_MARGIN_MS),
    );
    const responses = await Promise.all(
      images.map((img) =>
        textract.send(
          new AnalyzeExpenseCommand({ Document: { S3Object: { Bucket: bucket, Name: img.image_key } } }),
          { abortSignal: signal },
        ),
      ),
    );

    const merged = mergePages(responses.map(parsePage));

    await db.transaction(async (tx) => {
      // Only finish a receipt that is still processing; it may have been deleted meanwhile.
      const updated = await db.query<{ id: string }>(
        `UPDATE receipts SET
           status = 'needs_review', vendor = :vendor, receipt_date = :date,
           subtotal_cents = :subtotal, tax_cents = :tax, total_cents = :total,
           currency = :currency, ocr_confidence = :confidence, updated_at = now()
         WHERE id = :id AND status = 'processing'
         RETURNING id`,
        [
          param.uuid("id", receiptId),
          param.text("vendor", merged.vendor),
          param.date("date", merged.receiptDate),
          param.int("subtotal", merged.subtotalCents),
          param.int("tax", merged.taxCents),
          param.int("total", merged.totalCents),
          param.text("currency", merged.currency),
          param.json("confidence", merged.confidence),
        ],
        tx,
      );
      if (updated.length === 0) return;

      await db.batch(
        "UPDATE receipt_images SET ocr_raw = :raw WHERE receipt_id = :id AND page = :page",
        images.map((img, i) => [
          param.uuid("id", receiptId),
          param.int("page", img.page),
          param.json("raw", stripMetadata(responses[i]!)),
        ]),
        tx,
      );
      await replaceLineItems(db, receiptId, merged.lineItems, tx);
    });

    console.log("Extracted receipt", receiptId, `${images.length} page(s)`, `${merged.lineItems.length} item(s)`);
  } catch (err) {
    console.error("Extraction failed", receiptId, err);
    await db.query(
      "UPDATE receipts SET status = 'failed', updated_at = now() WHERE id = :id AND status = 'processing'",
      [param.uuid("id", receiptId)],
    );
  }
}

/** Drops the SDK's $metadata so only Textract's own response is stored. */
function stripMetadata<T extends { $metadata?: unknown }>(response: T): Omit<T, "$metadata"> {
  const { $metadata: _, ...rest } = response;
  return rest;
}
