// Turns Textract AnalyzeExpense responses into receipt fields, and merges the
// pages of a long receipt: store and date from the first page, totals from the
// last, and line items joined in order with overlapping repeats removed.
// Pure functions only, so the parsing rules are unit-testable.
import type { AnalyzeExpenseResponse, ExpenseField } from "@aws-sdk/client-textract";

export interface Field<T> {
  value: T;
  confidence: number;
}

export interface ExtractedLineItem {
  description: string | null;
  quantity: number | null;
  unitPriceCents: number | null;
  amountCents: number | null;
  /** Lowest confidence among the item's detected fields. */
  confidence: number;
}

export interface PageExtraction {
  vendor?: Field<string>;
  receiptDate?: Field<string>;
  subtotalCents?: Field<number>;
  taxCents?: Field<number>;
  totalCents?: Field<number>;
  currency?: Field<string>;
  lineItems: ExtractedLineItem[];
}

export interface OcrConfidence {
  vendor?: number;
  receiptDate?: number;
  subtotalCents?: number;
  taxCents?: number;
  totalCents?: number;
  currency?: number;
  lineItems: number[];
}

export interface MergedExtraction {
  vendor: string | null;
  receiptDate: string | null;
  subtotalCents: number | null;
  taxCents: number | null;
  totalCents: number | null;
  currency: string;
  lineItems: Omit<ExtractedLineItem, "confidence">[];
  confidence: OcrConfidence;
}

const DEFAULT_CURRENCY = "USD";

/** Largest number of trailing/leading line items compared when removing page overlap. */
const MAX_OVERLAP_ITEMS = 8;

export function parsePage(response: AnalyzeExpenseResponse): PageExtraction {
  const page: PageExtraction = { lineItems: [] };
  const better = <T>(current: Field<T> | undefined, next: Field<T> | undefined) =>
    next && (!current || next.confidence > current.confidence) ? next : current;

  for (const doc of response.ExpenseDocuments ?? []) {
    let total: Field<number> | undefined;
    let amountPaid: Field<number> | undefined;
    let currencyField: Field<string> | undefined;

    // Resolve document currency before parsing amounts so field order does not
    // affect the units. A currency attached to an individual amount still wins.
    for (const field of doc.SummaryFields ?? []) {
      const code = field.Currency?.Code;
      if (code && /^[A-Z]{3}$/.test(code)) {
        currencyField = better(currencyField, {
          value: code,
          confidence: field.Currency?.Confidence ?? 0,
        });
      }
    }
    const docCurrency = currencyField?.value ?? DEFAULT_CURRENCY;

    for (const field of doc.SummaryFields ?? []) {
      const type = field.Type?.Text;
      const text = valueText(field);
      if (!type || !text) continue;
      const confidence = field.ValueDetection?.Confidence ?? 0;
      const fieldCurrency = field.Currency?.Code ?? docCurrency;

      switch (type) {
        case "VENDOR_NAME":
          page.vendor = better(page.vendor, { value: text.replace(/\s+/g, " "), confidence });
          break;
        case "INVOICE_RECEIPT_DATE": {
          const date = parseReceiptDate(text);
          if (date) page.receiptDate = better(page.receiptDate, { value: date, confidence });
          break;
        }
        case "SUBTOTAL":
          page.subtotalCents = better(page.subtotalCents, money(text, confidence, fieldCurrency));
          break;
        case "TAX": {
          // Receipts often list several tax lines plus a tax total; the largest is
          // usually the total. Review catches the rest.
          const tax = money(text, confidence, fieldCurrency);
          if (tax && (!page.taxCents || tax.value > page.taxCents.value)) page.taxCents = tax;
          break;
        }
        case "TOTAL":
          total = better(total, money(text, confidence, fieldCurrency));
          break;
        case "AMOUNT_PAID":
          amountPaid = better(amountPaid, money(text, confidence, fieldCurrency));
          break;
      }
    }

    page.totalCents = better(page.totalCents, total ?? amountPaid);
    page.currency = better(page.currency, currencyField);

    for (const group of doc.LineItemGroups ?? []) {
      for (const item of group.LineItems ?? []) {
        const parsed = parseLineItem(item.LineItemExpenseFields ?? [], docCurrency);
        if (parsed) page.lineItems.push(parsed);
      }
    }
  }

  return page;
}

function parseLineItem(fields: ExpenseField[], fallbackCurrency: string): ExtractedLineItem | undefined {
  const item: ExtractedLineItem = {
    description: null,
    quantity: null,
    unitPriceCents: null,
    amountCents: null,
    confidence: 100,
  };
  let seen = false;

  for (const field of fields) {
    const text = valueText(field);
    if (!text) continue;
    const confidence = field.ValueDetection?.Confidence ?? 0;
    switch (field.Type?.Text) {
      case "ITEM":
        item.description = text.replace(/\s+/g, " ");
        break;
      case "PRICE":
        item.amountCents = parseMoneyCents(text, field.Currency?.Code ?? fallbackCurrency);
        break;
      case "UNIT_PRICE":
        item.unitPriceCents = parseMoneyCents(text, field.Currency?.Code ?? fallbackCurrency);
        break;
      case "QUANTITY":
        item.quantity = parseQuantity(text);
        break;
      default:
        continue;
    }
    seen = true;
    item.confidence = Math.min(item.confidence, confidence);
  }

  return seen && (item.description || item.amountCents !== null) ? item : undefined;
}

export function mergePages(pages: PageExtraction[]): MergedExtraction {
  const first = <K extends keyof PageExtraction>(key: K) =>
    pages.find((p) => p[key] !== undefined)?.[key];
  const last = <K extends keyof PageExtraction>(key: K) =>
    pages.findLast((p) => p[key] !== undefined)?.[key];

  const vendor = first("vendor") as Field<string> | undefined;
  const receiptDate = first("receiptDate") as Field<string> | undefined;
  const subtotal = last("subtotalCents") as Field<number> | undefined;
  const tax = last("taxCents") as Field<number> | undefined;
  const total = last("totalCents") as Field<number> | undefined;
  // Prefer the currency printed with the total, which is on the last page with a total.
  const currency =
    pages.findLast((p) => p.totalCents !== undefined && p.currency !== undefined)?.currency ??
    (last("currency") as Field<string> | undefined);

  const items: ExtractedLineItem[] = [];
  for (const page of pages) {
    items.push(...removeOverlap(items, page.lineItems));
  }

  return {
    vendor: vendor?.value ?? null,
    receiptDate: receiptDate?.value ?? null,
    subtotalCents: subtotal?.value ?? null,
    taxCents: tax?.value ?? null,
    totalCents: total?.value ?? null,
    currency: currency?.value ?? DEFAULT_CURRENCY,
    lineItems: items.map(({ confidence: _, ...rest }) => rest),
    confidence: {
      vendor: round(vendor?.confidence),
      receiptDate: round(receiptDate?.confidence),
      subtotalCents: round(subtotal?.confidence),
      taxCents: round(tax?.confidence),
      totalCents: round(total?.confidence),
      currency: round(currency?.confidence),
      lineItems: items.map((i) => round(i.confidence)!),
    },
  };
}

/**
 * Drops the leading items of `next` that repeat the trailing items of `prev`,
 * which happens when consecutive photos of a long receipt overlap. Uses the
 * longest matching run. Two genuinely identical purchases straddling a page
 * break would also be merged; the review step is there to catch that.
 */
export function removeOverlap(
  prev: ExtractedLineItem[],
  next: ExtractedLineItem[],
): ExtractedLineItem[] {
  const maxK = Math.min(prev.length, next.length, MAX_OVERLAP_ITEMS);
  for (let k = maxK; k > 0; k--) {
    let matches = true;
    for (let i = 0; i < k && matches; i++) {
      matches = sameItem(prev[prev.length - k + i]!, next[i]!);
    }
    if (matches) return next.slice(k);
  }
  return next;
}

function sameItem(a: ExtractedLineItem, b: ExtractedLineItem): boolean {
  const norm = (s: string | null) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return norm(a.description) === norm(b.description) && a.amountCents === b.amountCents;
}

function valueText(field: ExpenseField): string | undefined {
  return field.ValueDetection?.Text?.trim() || undefined;
}

function money(text: string, confidence: number, currency = DEFAULT_CURRENCY): Field<number> | undefined {
  const value = parseMoneyCents(text, currency);
  return value === null ? undefined : { value, confidence };
}

function round(n: number | undefined): number | undefined {
  return n === undefined ? undefined : Math.round(n * 10) / 10;
}

/**
 * Parses a printed amount into integer minor units without floating point:
 * "$1,234.56" → 123456, "12,50 €" → 1250, "(3.00)" or "3.00-" → -300.
 */
export function minorUnitDigits(currency = DEFAULT_CURRENCY): number {
  try {
    return (
      new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions()
        .maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

export function parseMoneyCents(text: string, currency = DEFAULT_CURRENCY): number | null {
  const digits = minorUnitDigits(currency);
  const negative = /^\s*\(.*\)\s*$/.test(text) || /-/.test(text);
  const s = text.replace(/[^\d.,]/g, "");
  if (!/\d/.test(s)) return null;

  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let decimalIndex = -1;
  if (lastDot >= 0 && lastComma >= 0) {
    decimalIndex = Math.max(lastDot, lastComma);
  } else if (lastComma >= 0) {
    // A lone comma followed by the currency's minor-unit digits is a decimal
    // comma ("12,50"); otherwise commas are thousands separators ("1,234").
    if (
      s.indexOf(",") === lastComma &&
      digits > 0 &&
      new RegExp(`^\\d{${digits}}$`).test(s.slice(lastComma + 1))
    ) decimalIndex = lastComma;
  } else if (lastDot >= 0) {
    // Several dots are thousands separators ("1.234.567"); one dot is a decimal point.
    if (s.indexOf(".") === lastDot) decimalIndex = lastDot;
  }

  const whole = (decimalIndex >= 0 ? s.slice(0, decimalIndex) : s).replace(/[.,]/g, "");
  const fraction = decimalIndex >= 0 ? s.slice(decimalIndex + 1).replace(/[.,]/g, "") : "";
  if (whole.length > 9) return null; // larger than any receipt, and beyond int4 cents

  const minorUnits =
    Number(whole || "0") * 10 ** digits +
    Number(fraction.padEnd(digits, "0").slice(0, digits) || "0");
  return negative ? -minorUnits : minorUnits;
}

export function parseQuantity(text: string): number | null {
  const match = /\d+(?:[.,]\d+)?/.exec(text);
  if (!match) return null;
  const value = Math.round(Number(match[0].replace(",", ".")) * 1000) / 1000;
  return Number.isFinite(value) && value < 10_000_000 ? value : null;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * Parses common receipt date formats to YYYY-MM-DD. Numeric dates are read as
 * US month/day unless the first number can only be a day.
 */
export function parseReceiptDate(text: string): string | null {
  let m = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text);
  if (m) return isoDate(+m[1]!, +m[2]!, +m[3]!);

  m = /(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/.exec(text);
  if (m) {
    const [a, b, y] = [+m[1]!, +m[2]!, +m[3]!];
    return a > 12 ? isoDate(y, b, a) : isoDate(y, a, b);
  }

  m = /\b(\d{1,2})\s*([A-Za-z]{3,9})\.?,?\s*(\d{2,4})\b/.exec(text);
  if (m && MONTHS[m[2]!.slice(0, 3).toLowerCase()]) {
    return isoDate(+m[3]!, MONTHS[m[2]!.slice(0, 3).toLowerCase()]!, +m[1]!);
  }

  m = /\b([A-Za-z]{3,9})\.?\s*(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{2,4})\b/.exec(text);
  if (m && MONTHS[m[1]!.slice(0, 3).toLowerCase()]) {
    return isoDate(+m[3]!, MONTHS[m[1]!.slice(0, 3).toLowerCase()]!, +m[2]!);
  }

  return null;
}

function isoDate(year: number, month: number, day: number): string | null {
  if (year < 100) year += 2000;
  if (year < 2000 || year > 2100) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return d.toISOString().slice(0, 10);
}
