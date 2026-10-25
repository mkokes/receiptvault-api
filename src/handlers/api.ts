// Receipt API: every HTTP API route is served by this one Lambda, dispatched on
// routeKey. API Gateway has already verified the Cognito JWT.
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { SqlParameter } from "@aws-sdk/client-rds-data";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type {
  APIGatewayProxyEventV2WithJWTAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import { z } from "zod";
import { resolveCaller, type Caller } from "../lib/auth.ts";
import { Db, dbConfigFromEnv, param } from "../lib/db.ts";
import { requireEnv } from "../lib/env.ts";
import {
  conflict,
  errorResponse,
  HttpError,
  json,
  notFound,
  parseBody,
  parseWith,
} from "../lib/http.ts";
import {
  findPossibleDuplicates,
  getImageKeys,
  getLineItems,
  getOcrConfidence,
  getReceipt,
  replaceLineItems,
  searchReceipts,
  type Receipt,
} from "../lib/receipts.ts";
import { imageKey } from "../lib/s3keys.ts";

const MAX_PAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const UPLOAD_URL_TTL_SECONDS = 15 * 60;
const VIEW_URL_TTL_SECONDS = 5 * 60;
/** A receipt stuck in processing this long (worker crashed) can be retried. */
const STALE_PROCESSING_MS = 5 * 60 * 1000;

const db = new Db(dbConfigFromEnv());
const s3 = new S3Client({});
const lambda = new LambdaClient({});
const bucket = requireEnv("RECEIPTS_BUCKET");
const workerFunction = requireEnv("WORKER_FUNCTION_NAME");

type Event = APIGatewayProxyEventV2WithJWTAuthorizer;
type Handler = (event: Event, caller: Caller) => Promise<APIGatewayProxyStructuredResultV2>;

const uuid = z.uuid();
const isoDate = z.iso.date();
const currency = z.string().regex(/^[A-Z]{3}$/, "must be a 3-letter ISO 4217 code");
const cents = z.number().int().min(-1_000_000_000).max(1_000_000_000);

const routes: Record<string, Handler> = {
  "POST /uploads": createUploads,
  "POST /receipts": createReceipt,
  "GET /receipts": search,
  "GET /receipts/{id}": getOne,
  "PATCH /receipts/{id}": update,
  "DELETE /receipts/{id}": remove,
  "GET /me": me,
};

export async function handler(event: Event): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    const route = routes[event.routeKey];
    if (!route) throw new HttpError(404, "not_found", "No such route");
    const caller = await resolveCaller(event, db);
    return await route(event, caller);
  } catch (err) {
    return errorResponse(err);
  }
}

// POST /uploads

const UploadRequest = z.strictObject({
  receiptId: uuid,
  pages: z
    .array(
      z.strictObject({
        page: z.number().int().min(1).max(MAX_PAGES),
        sizeBytes: z.number().int().min(1).max(MAX_IMAGE_BYTES),
      }),
    )
    .min(1)
    .max(MAX_PAGES)
    .refine((pages) => new Set(pages.map((p) => p.page)).size === pages.length, "duplicate page"),
});

async function createUploads(event: Event, caller: Caller) {
  const body = parseBody(event, UploadRequest);

  const existing = await getReceipt(db, caller.householdId, body.receiptId);
  if (existing && existing.status !== "failed") {
    throw conflict(`Receipt is already ${existing.status}; its images can't be replaced`);
  }

  const expiresAt = new Date(Date.now() + UPLOAD_URL_TTL_SECONDS * 1000).toISOString();
  const uploads = await Promise.all(
    body.pages.map(async ({ page, sizeBytes }) => ({
      page,
      // Signing content-type and content-length makes S3 reject anything but a
      // JPEG of exactly the declared size, which enforces the size limit.
      url: await getSignedUrl(
        s3,
        new PutObjectCommand({
          Bucket: bucket,
          Key: imageKey(caller.householdId, body.receiptId, page),
          ContentType: "image/jpeg",
          ContentLength: sizeBytes,
        }),
        {
          expiresIn: UPLOAD_URL_TTL_SECONDS,
          signableHeaders: new Set(["content-type", "content-length"]),
        },
      ),
      expiresAt,
    })),
  );
  return json(200, { uploads });
}

// POST /receipts

const CreateReceiptRequest = z.strictObject({
  id: uuid,
  pageCount: z.number().int().min(1).max(MAX_PAGES),
  capturedAt: z.iso.datetime({ offset: true }),
});

async function createReceipt(event: Event, caller: Caller) {
  const body = parseBody(event, CreateReceiptRequest);

  const existing = await getReceipt(db, caller.householdId, body.id);
  if (existing && !isRetryable(existing)) return json(200, existing);
  if (existing && existing.pageCount !== body.pageCount) {
    throw conflict("pageCount doesn't match the existing receipt");
  }

  const keys = Array.from({ length: body.pageCount }, (_, i) =>
    imageKey(caller.householdId, body.id, i + 1),
  );
  const missing = (
    await Promise.all(keys.map(async (key, i) => ((await objectExists(key)) ? null : i + 1)))
  ).filter((p) => p !== null);
  if (missing.length) {
    throw new HttpError(422, "images_missing", `Pages not uploaded: ${missing.join(", ")}`);
  }

  const receipt = await db.transaction(async (tx) => {
    if (existing) {
      await db.query(
        "UPDATE receipts SET status = 'processing', updated_at = now() WHERE id = :id",
        [param.uuid("id", body.id)],
        tx,
      );
    } else {
      // ON CONFLICT covers a concurrent retry; the household check below stops
      // anyone claiming another household's ID.
      await db.query(
        `INSERT INTO receipts (id, household_id, uploaded_by, page_count, status, captured_at)
         VALUES (:id, :household, :user, :pages, 'processing', :captured)
         ON CONFLICT (id) DO NOTHING`,
        [
          param.uuid("id", body.id),
          param.uuid("household", caller.householdId),
          param.uuid("user", caller.userId),
          param.int("pages", body.pageCount),
          param.timestamp("captured", body.capturedAt),
        ],
        tx,
      );
      await db.batch(
        `INSERT INTO receipt_images (receipt_id, page, image_key)
         VALUES (:id, :page, :key) ON CONFLICT DO NOTHING`,
        keys.map((key, i) => [
          param.uuid("id", body.id),
          param.int("page", i + 1),
          param.text("key", key),
        ]),
        tx,
      );
    }
    const saved = await getReceipt(db, caller.householdId, body.id, tx);
    if (!saved) throw conflict("Receipt ID is already in use");
    return saved;
  });

  try {
    await lambda.send(
      new InvokeCommand({
        FunctionName: workerFunction,
        InvocationType: "Event",
        Payload: JSON.stringify({ receiptId: receipt.id }),
      }),
    );
  } catch (err) {
    await db.query("UPDATE receipts SET status = 'failed', updated_at = now() WHERE id = :id", [
      param.uuid("id", receipt.id),
    ]);
    throw err;
  }

  return json(202, receipt);
}

function isRetryable(receipt: Receipt): boolean {
  return (
    receipt.status === "failed" ||
    (receipt.status === "processing" &&
      Date.now() - Date.parse(receipt.updatedAt) > STALE_PROCESSING_MS)
  );
}

async function objectExists(key: string): Promise<boolean> {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (err) {
    if (err instanceof NotFound) return false;
    throw err;
  }
}

// GET /receipts

const statuses = ["processing", "needs_review", "confirmed", "failed"] as const;

const SearchQuery = z
  .strictObject({
    vendor: z.string().trim().min(1).max(200).optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    minTotal: z.coerce.number().int().min(0).optional(),
    maxTotal: z.coerce.number().int().min(0).optional(),
    currency: currency.optional(),
    // HTTP APIs join repeated query parameters with commas.
    status: z
      .string()
      .transform((s) => s.split(","))
      .pipe(z.array(z.enum(statuses)))
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(200).optional(),
  });

async function search(event: Event, caller: Caller) {
  const query = parseWith(SearchQuery, event.queryStringParameters ?? {});
  return json(200, await searchReceipts(db, caller.householdId, query));
}

// GET /receipts/{id}

async function getOne(event: Event, caller: Caller) {
  return json(200, await loadDetail(caller, receiptIdParam(event)));
}

async function loadDetail(caller: Caller, id: string) {
  const receipt = await getReceipt(db, caller.householdId, id);
  if (!receipt) throw notFound();

  const [lineItems, imageKeys, ocrConfidence, possibleDuplicates] = await Promise.all([
    getLineItems(db, id),
    getImageKeys(db, id),
    getOcrConfidence(db, id),
    findPossibleDuplicates(db, caller.householdId, receipt),
  ]);

  const expiresAt = new Date(Date.now() + VIEW_URL_TTL_SECONDS * 1000).toISOString();
  const images = await Promise.all(
    imageKeys.map(async ({ page, imageKey }) => ({
      page,
      url: await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: imageKey }), {
        expiresIn: VIEW_URL_TTL_SECONDS,
      }),
      expiresAt,
    })),
  );

  return { ...receipt, lineItems, images, ocrConfidence, possibleDuplicates };
}

function receiptIdParam(event: Event): string {
  const id = event.pathParameters?.id;
  if (!uuid.safeParse(id).success) throw notFound();
  return id!;
}

// PATCH /receipts/{id}

const LineItemInput = z.strictObject({
  description: z.string().trim().max(500).nullable(),
  quantity: z.number().min(0).max(9_999_999).nullable(),
  unitPriceCents: cents.nullable(),
  amountCents: cents.nullable(),
});

const UpdateReceiptRequest = z
  .strictObject({
    vendor: z.string().trim().max(200).nullable().optional(),
    receiptDate: isoDate.nullable().optional(),
    subtotalCents: cents.nullable().optional(),
    taxCents: cents.nullable().optional(),
    totalCents: cents.nullable().optional(),
    currency: currency.optional(),
    lineItems: z.array(LineItemInput).max(500).optional(),
    status: z.literal("confirmed").optional(),
  })
  .refine((b) => Object.keys(b).length > 0, "at least one field is required");

type UpdateBody = z.infer<typeof UpdateReceiptRequest>;

/** Request field → column and parameter for the simple (non-line-item) fields. */
const UPDATABLE: {
  [K in Exclude<keyof UpdateBody, "lineItems">]: [string, (name: string, v: NonNullable<UpdateBody[K]> | null) => SqlParameter];
} = {
  vendor: ["vendor", param.text],
  receiptDate: ["receipt_date", param.date],
  subtotalCents: ["subtotal_cents", param.int],
  taxCents: ["tax_cents", param.int],
  totalCents: ["total_cents", param.int],
  currency: ["currency", param.text],
  status: ["status", param.text],
};

async function update(event: Event, caller: Caller) {
  const id = receiptIdParam(event);
  const body = parseBody(event, UpdateReceiptRequest);

  await db.transaction(async (tx) => {
    // Lock the row so a concurrent worker finish can't interleave with the edit.
    const [row] = await db.query<{ status: string }>(
      "SELECT status FROM receipts WHERE id = :id AND household_id = :household FOR UPDATE",
      [param.uuid("id", id), param.uuid("household", caller.householdId)],
      tx,
    );
    if (!row) throw notFound();
    if (row.status === "processing") throw conflict("Receipt is still being processed");

    const sets = ["updated_at = now()"];
    const params = [param.uuid("id", id)];
    for (const field of Object.keys(UPDATABLE) as (keyof typeof UPDATABLE)[]) {
      const value = body[field];
      if (value === undefined) continue;
      const [column, build] = UPDATABLE[field] as [string, (n: string, v: unknown) => SqlParameter];
      sets.push(`${column} = :${field}`);
      params.push(build(field, value));
    }
    await db.query(`UPDATE receipts SET ${sets.join(", ")} WHERE id = :id`, params, tx);

    if (body.lineItems) await replaceLineItems(db, id, body.lineItems, tx);
  });

  return json(200, await loadDetail(caller, id));
}

// DELETE /receipts/{id}

async function remove(event: Event, caller: Caller) {
  const id = receiptIdParam(event);
  if (!(await getReceipt(db, caller.householdId, id))) throw notFound();

  const imageKeys = await getImageKeys(db, id);
  await db.query("DELETE FROM receipts WHERE id = :id AND household_id = :household", [
    param.uuid("id", id),
    param.uuid("household", caller.householdId),
  ]);

  // The row is gone either way; an image left behind is caught by the S3
  // lifecycle rule, so log rather than fail the request.
  if (imageKeys.length) {
    try {
      const result = await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: imageKeys.map((k) => ({ Key: k.imageKey })), Quiet: true },
        }),
      );
      if (result.Errors?.length) console.error("Image delete errors", id, result.Errors);
    } catch (err) {
      console.error("Image delete failed", id, err);
    }
  }

  return json(204);
}

// GET /me

async function me(_event: Event, caller: Caller) {
  const [household] = await db.query<{ name: string }>(
    "SELECT name FROM households WHERE id = :id",
    [param.uuid("id", caller.householdId)],
  );
  return json(200, {
    user: { id: caller.userId, email: caller.email, displayName: caller.displayName },
    household: { id: caller.householdId, name: household?.name ?? "" },
  });
}
