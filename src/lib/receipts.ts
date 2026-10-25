// Receipt queries shared by the API and worker. Every query is scoped by
// household_id. Rows come back from the Data API as JSON, so timestamps are
// formatted to ISO 8601 in SQL and numerics cast to float8.
import { param, type Db } from "./db.ts";
import { badRequest } from "./http.ts";

export type ReceiptStatus = "processing" | "needs_review" | "confirmed" | "failed";

export interface Receipt {
  id: string;
  status: ReceiptStatus;
  pageCount: number;
  vendor: string | null;
  receiptDate: string | null;
  subtotalCents: number | null;
  taxCents: number | null;
  totalCents: number | null;
  currency: string;
  uploadedBy: string;
  capturedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface LineItem {
  description: string | null;
  quantity: number | null;
  unitPriceCents: number | null;
  amountCents: number | null;
}

interface ReceiptRow {
  id: string;
  status: ReceiptStatus;
  page_count: number;
  vendor: string | null;
  receipt_date: string | null;
  subtotal_cents: number | null;
  tax_cents: number | null;
  total_cents: number | null;
  currency: string;
  uploaded_by: string;
  captured_at: string;
  created_at: string;
  updated_at: string;
  sort_date: string;
}

const iso = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Sort key for "newest first": receipt date, or capture date while unknown. */
const SORT_DATE = `COALESCE(r.receipt_date, (r.captured_at AT TIME ZONE 'UTC')::date)`;

export const RECEIPT_COLUMNS = `
  r.id, r.status, r.page_count, r.vendor, r.receipt_date::text AS receipt_date,
  r.subtotal_cents, r.tax_cents, r.total_cents, r.currency, r.uploaded_by,
  ${iso("r.captured_at")} AS captured_at,
  ${iso("r.created_at")} AS created_at,
  ${iso("r.updated_at")} AS updated_at,
  ${SORT_DATE}::text AS sort_date`;

export function toReceipt(row: ReceiptRow): Receipt {
  return {
    id: row.id,
    status: row.status,
    pageCount: row.page_count,
    vendor: row.vendor,
    receiptDate: row.receipt_date,
    subtotalCents: row.subtotal_cents,
    taxCents: row.tax_cents,
    totalCents: row.total_cents,
    currency: row.currency.trim(),
    uploadedBy: row.uploaded_by,
    capturedAt: row.captured_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getReceipt(
  db: Db,
  householdId: string,
  id: string,
  tx?: string,
): Promise<Receipt | undefined> {
  const [row] = await db.query<ReceiptRow>(
    `SELECT ${RECEIPT_COLUMNS} FROM receipts r WHERE r.id = :id AND r.household_id = :household`,
    [param.uuid("id", id), param.uuid("household", householdId)],
    tx,
  );
  return row && toReceipt(row);
}

export async function getLineItems(db: Db, receiptId: string, tx?: string): Promise<LineItem[]> {
  const rows = await db.query<{
    description: string | null;
    quantity: number | null;
    unit_price_cents: number | null;
    amount_cents: number | null;
  }>(
    `SELECT description, quantity::float8 AS quantity, unit_price_cents, amount_cents
     FROM receipt_line_items WHERE receipt_id = :id ORDER BY position`,
    [param.uuid("id", receiptId)],
    tx,
  );
  return rows.map((r) => ({
    description: r.description,
    quantity: r.quantity,
    unitPriceCents: r.unit_price_cents,
    amountCents: r.amount_cents,
  }));
}

/** Replaces all of a receipt's line items. Call inside a transaction. */
export async function replaceLineItems(
  db: Db,
  receiptId: string,
  items: LineItem[],
  tx: string,
): Promise<void> {
  await db.query("DELETE FROM receipt_line_items WHERE receipt_id = :id", [param.uuid("id", receiptId)], tx);
  await db.batch(
    `INSERT INTO receipt_line_items
       (receipt_id, position, description, quantity, unit_price_cents, amount_cents)
     VALUES (:receipt, :position, :description, :quantity, :unit, :amount)`,
    items.map((item, i) => [
      param.uuid("receipt", receiptId),
      param.int("position", i + 1),
      param.text("description", item.description),
      param.decimal("quantity", item.quantity),
      param.int("unit", item.unitPriceCents),
      param.int("amount", item.amountCents),
    ]),
    tx,
  );
}

export async function getImageKeys(
  db: Db,
  receiptId: string,
): Promise<{ page: number; imageKey: string }[]> {
  const rows = await db.query<{ page: number; image_key: string }>(
    "SELECT page, image_key FROM receipt_images WHERE receipt_id = :id ORDER BY page",
    [param.uuid("id", receiptId)],
  );
  return rows.map((r) => ({ page: r.page, imageKey: r.image_key }));
}

export async function getOcrConfidence(db: Db, receiptId: string): Promise<unknown> {
  const [row] = await db.query<{ ocr_confidence: string | null }>(
    "SELECT ocr_confidence::text AS ocr_confidence FROM receipts WHERE id = :id",
    [param.uuid("id", receiptId)],
  );
  return row?.ocr_confidence ? JSON.parse(row.ocr_confidence) : null;
}

/** Other receipts in the household with the same vendor, date, total, and currency. */
export async function findPossibleDuplicates(
  db: Db,
  householdId: string,
  receipt: Receipt,
): Promise<Receipt[]> {
  if (!receipt.vendor || !receipt.receiptDate || receipt.totalCents === null) return [];
  const rows = await db.query<ReceiptRow>(
    `SELECT ${RECEIPT_COLUMNS} FROM receipts r
     WHERE r.household_id = :household AND r.id <> :id
       AND lower(trim(r.vendor)) = lower(trim(:vendor))
       AND r.receipt_date = :date AND r.total_cents = :total AND r.currency = :currency
     ORDER BY r.created_at
     LIMIT 5`,
    [
      param.uuid("household", householdId),
      param.uuid("id", receipt.id),
      param.text("vendor", receipt.vendor),
      param.date("date", receipt.receiptDate),
      param.int("total", receipt.totalCents),
      param.text("currency", receipt.currency),
    ],
  );
  return rows.map(toReceipt);
}

export interface SearchFilters {
  vendor?: string;
  from?: string;
  to?: string;
  minTotal?: number;
  maxTotal?: number;
  currency?: string;
  status?: ReceiptStatus[];
  limit: number;
  cursor?: string;
}

export async function searchReceipts(
  db: Db,
  householdId: string,
  f: SearchFilters,
): Promise<{ items: Receipt[]; nextCursor: string | null }> {
  const where = ["r.household_id = :household"];
  const params = [param.uuid("household", householdId)];

  if (f.vendor) {
    where.push(`r.vendor ILIKE '%' || :vendor || '%'`);
    params.push(param.text("vendor", f.vendor.replace(/[\\%_]/g, (c) => `\\${c}`)));
  }
  if (f.from) {
    where.push(`${SORT_DATE} >= :from`);
    params.push(param.date("from", f.from));
  }
  if (f.to) {
    where.push(`${SORT_DATE} <= :to`);
    params.push(param.date("to", f.to));
  }
  const currency = f.currency ?? (f.minTotal !== undefined || f.maxTotal !== undefined ? "USD" : undefined);
  if (currency) {
    where.push("r.currency = :currency");
    params.push(param.text("currency", currency));
  }
  if (f.minTotal !== undefined) {
    where.push("r.total_cents >= :minTotal");
    params.push(param.int("minTotal", f.minTotal));
  }
  if (f.maxTotal !== undefined) {
    where.push("r.total_cents <= :maxTotal");
    params.push(param.int("maxTotal", f.maxTotal));
  }
  if (f.status?.length) {
    const names = f.status.map((_, i) => `:status${i}`);
    where.push(`r.status IN (${names.join(", ")})`);
    f.status.forEach((s, i) => params.push(param.text(`status${i}`, s)));
  }
  if (f.cursor) {
    const c = decodeCursor(f.cursor);
    where.push(`(${SORT_DATE}, r.id) < (:cursorDate, :cursorId)`);
    params.push(param.date("cursorDate", c.date), param.uuid("cursorId", c.id));
  }

  const rows = await db.query<ReceiptRow>(
    `SELECT ${RECEIPT_COLUMNS} FROM receipts r
     WHERE ${where.join(" AND ")}
     ORDER BY ${SORT_DATE} DESC, r.id DESC
     LIMIT ${f.limit + 1}`,
    params,
  );

  const page = rows.slice(0, f.limit);
  const lastRow = page.at(-1);
  return {
    items: page.map(toReceipt),
    nextCursor: rows.length > f.limit && lastRow ? encodeCursor(lastRow.sort_date, lastRow.id) : null,
  };
}

export function encodeCursor(date: string, id: string): string {
  return Buffer.from(JSON.stringify({ d: date, i: id })).toString("base64url");
}

export function decodeCursor(cursor: string): { date: string; id: string } {
  try {
    const { d, i } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) &&
      typeof i === "string" && /^[0-9a-f-]{36}$/i.test(i)
    ) {
      return { date: d, id: i };
    }
  } catch {
    // fall through
  }
  throw badRequest("cursor: invalid");
}
