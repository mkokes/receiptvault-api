import type { AnalyzeExpenseResponse, ExpenseField } from "@aws-sdk/client-textract";
import { describe, expect, it } from "vitest";
import {
  mergePages,
  minorUnitDigits,
  parseMoneyCents,
  parsePage,
  parseQuantity,
  parseReceiptDate,
  removeOverlap,
  type ExtractedLineItem,
  type PageExtraction,
} from "../src/lib/extract.ts";

const field = (type: string, text: string, confidence = 99, currency?: string): ExpenseField => ({
  Type: { Text: type, Confidence: 99 },
  ValueDetection: { Text: text, Confidence: confidence },
  ...(currency ? { Currency: { Code: currency, Confidence: 90 } } : {}),
});

const lineItem = (item: string, price: string, extra: ExpenseField[] = []) => ({
  LineItemExpenseFields: [field("ITEM", item), field("PRICE", price), ...extra],
});

const item = (description: string, amountCents: number): ExtractedLineItem => ({
  description,
  quantity: null,
  unitPriceCents: null,
  amountCents,
  confidence: 95,
});

describe("parseMoneyCents", () => {
  it.each([
    ["$12.34", 1234],
    ["12", 1200],
    ["1,234.56", 123456],
    ["$ 1,234", 123400],
    ["12,50 €", 1250],
    ["1.234,56", 123456],
    ["1.234.567", 123456700],
    ["0.5", 50],
    ["(3.00)", -300],
    ["3.00-", -300],
    ["-$4.99", -499],
  ])("%s → %d", (text, cents) => expect(parseMoneyCents(text)).toBe(cents));

  it.each(["", "N/A", "$", "12345678901.00"])("rejects %j", (text) =>
    expect(parseMoneyCents(text)).toBeNull(),
  );

  it.each([
    ["¥1,250", "JPY", 1250],
    ["1250", "JPY", 1250],
    ["-¥500", "JPY", -500],
    ["1250.00", "JPY", 1250],
    ["₩15,000", "KRW", 15000],
    ["₩1,234,567", "KRW", 1234567],
  ])("%s (%s) → %d", (text, currency, minorUnits) =>
    expect(parseMoneyCents(text, currency)).toBe(minorUnits),
  );

  it("uses the currency's minor-unit digits", () => {
    expect(parseMoneyCents("1.234", "KWD")).toBe(1234);
    expect(parseMoneyCents("1,234", "KWD")).toBe(1234);
  });
});

describe("minorUnitDigits", () => {
  it.each([
    ["USD", 2],
    ["EUR", 2],
    ["JPY", 0],
    ["KRW", 0],
  ])("%s has %d minor-unit digits", (currency, digits) =>
    expect(minorUnitDigits(currency)).toBe(digits),
  );

  it("falls back to 2 for an invalid currency", () => {
    expect(minorUnitDigits("not-a-currency")).toBe(2);
  });
});

describe("parseReceiptDate", () => {
  it.each([
    ["10/25/2026", "2026-10-25"],
    ["10/25/26 14:32", "2026-10-25"],
    ["25/10/2026", "2026-10-25"],
    ["2026-10-25", "2026-10-25"],
    ["2026/1/5", "2026-01-05"],
    ["Oct 25, 2026", "2026-10-25"],
    ["October 5th, 2026", "2026-10-05"],
    ["25 Oct 2026", "2026-10-25"],
    ["DATE: 03-07-2026", "2026-03-07"],
  ])("%s → %s", (text, iso) => expect(parseReceiptDate(text)).toBe(iso));

  it.each(["02/30/2026", "13/13/2026", "no date", "12/25/1899"])("rejects %j", (text) =>
    expect(parseReceiptDate(text)).toBeNull(),
  );
});

describe("parseQuantity", () => {
  it.each([
    ["2", 2],
    ["1.5 lb", 1.5],
    ["0,375", 0.375],
    ["x3", 3],
  ])("%s → %d", (text, qty) => expect(parseQuantity(text)).toBe(qty));

  it("returns null without a number", () => expect(parseQuantity("each")).toBeNull());
});

describe("parsePage", () => {
  it("extracts summary fields, preferring the most confident value", () => {
    const response: AnalyzeExpenseResponse = {
      ExpenseDocuments: [
        {
          SummaryFields: [
            field("VENDOR_NAME", "TRADER\nJOE'S", 98),
            field("VENDOR_NAME", "TJ", 40),
            field("INVOICE_RECEIPT_DATE", "10/25/2026", 97),
            field("SUBTOTAL", "$20.00", 96),
            field("TAX", "$0.80", 95),
            field("TAX", "$1.60", 94),
            field("TOTAL", "$21.60", 99, "USD"),
            field("AMOUNT_PAID", "$25.00", 99),
          ],
          LineItemGroups: [
            {
              LineItems: [
                lineItem("BANANAS", "1.20", [field("QUANTITY", "4", 80), field("UNIT_PRICE", "0.30")]),
                lineItem("COFFEE", "18.80"),
                { LineItemExpenseFields: [field("EXPENSE_ROW", "junk")] },
              ],
            },
          ],
        },
      ],
    };

    const page = parsePage(response);
    expect(page.vendor).toEqual({ value: "TRADER JOE'S", confidence: 98 });
    expect(page.receiptDate?.value).toBe("2026-10-25");
    expect(page.subtotalCents?.value).toBe(2000);
    expect(page.taxCents?.value).toBe(160);
    expect(page.totalCents?.value).toBe(2160); // TOTAL wins over AMOUNT_PAID
    expect(page.currency?.value).toBe("USD");
    expect(page.lineItems).toEqual([
      { description: "BANANAS", quantity: 4, unitPriceCents: 30, amountCents: 120, confidence: 80 },
      { description: "COFFEE", quantity: null, unitPriceCents: null, amountCents: 1880, confidence: 99 },
    ]);
  });

  it("falls back to AMOUNT_PAID when there is no TOTAL", () => {
    const page = parsePage({ ExpenseDocuments: [{ SummaryFields: [field("AMOUNT_PAID", "9.99")] }] });
    expect(page.totalCents?.value).toBe(999);
  });

  it("parses JPY summary and line-item amounts regardless of summary field order", () => {
    const page = parsePage({
      ExpenseDocuments: [
        {
          SummaryFields: [
            field("TOTAL", "¥1,250"),
            field("TAX", "¥100"),
            field("SUBTOTAL", "¥1,150"),
            field("CURRENCY", "JPY", 99, "JPY"),
          ],
          LineItemGroups: [
            {
              LineItems: [
                {
                  LineItemExpenseFields: [
                    field("ITEM", "RICE"),
                    field("PRICE", "¥1,000"),
                    field("UNIT_PRICE", "¥500"),
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    expect(page.subtotalCents?.value).toBe(1150);
    expect(page.taxCents?.value).toBe(100);
    expect(page.totalCents?.value).toBe(1250);
    expect(page.currency?.value).toBe("JPY");
    expect(page.lineItems[0]).toMatchObject({ amountCents: 1000, unitPriceCents: 500 });
  });

  it("uses two minor-unit digits for EUR", () => {
    const page = parsePage({
      ExpenseDocuments: [
        {
          SummaryFields: [
            field("CURRENCY", "EUR", 99, "EUR"),
            field("SUBTOTAL", "12,50 €"),
            field("TOTAL", "15,00 €"),
          ],
        },
      ],
    });
    expect(page.subtotalCents?.value).toBe(1250);
    expect(page.totalCents?.value).toBe(1500);
  });

  it("handles an empty response", () => {
    expect(parsePage({})).toEqual({ lineItems: [] });
  });
});

describe("removeOverlap", () => {
  const prev = [item("A", 100), item("B", 200), item("C", 300)];

  it("drops the longest run repeated across the page break", () => {
    expect(removeOverlap(prev, [item("b", 200), item("C", 300), item("D", 400)])).toEqual([
      item("D", 400),
    ]);
  });

  it("ignores punctuation and case when comparing descriptions", () => {
    expect(removeOverlap(prev, [item("c.", 300), item("D", 400)])).toEqual([item("D", 400)]);
  });

  it("keeps items when amounts differ", () => {
    const next = [item("C", 301), item("D", 400)];
    expect(removeOverlap(prev, next)).toEqual(next);
  });

  it("keeps everything when there is no overlap", () => {
    const next = [item("D", 400)];
    expect(removeOverlap(prev, next)).toEqual(next);
    expect(removeOverlap([], next)).toEqual(next);
  });
});

describe("mergePages", () => {
  const conf = (value: unknown, confidence = 90) => ({ value, confidence }) as never;

  it("takes store and date from the first page and totals from the last", () => {
    const pages: PageExtraction[] = [
      {
        vendor: conf("COSTCO"),
        receiptDate: conf("2026-10-01"),
        totalCents: conf(999, 30), // stray number misread as a total on page 1
        lineItems: [item("A", 100), item("B", 200)],
      },
      { lineItems: [item("B", 200), item("C", 300)] },
      {
        vendor: conf("MEMBER SAVINGS"),
        subtotalCents: conf(600),
        taxCents: conf(48),
        totalCents: conf(648, 99),
        currency: conf("CAD", 88),
        lineItems: [item("C", 300)],
      },
    ];

    const merged = mergePages(pages);
    expect(merged).toMatchObject({
      vendor: "COSTCO",
      receiptDate: "2026-10-01",
      subtotalCents: 600,
      taxCents: 48,
      totalCents: 648,
      currency: "CAD",
    });
    expect(merged.lineItems.map((i) => i.description)).toEqual(["A", "B", "C"]);
    expect(merged.lineItems[0]).not.toHaveProperty("confidence");
    expect(merged.confidence).toMatchObject({ vendor: 90, totalCents: 99, currency: 88 });
    expect(merged.confidence.lineItems).toEqual([95, 95, 95]);
  });

  it("defaults currency to USD and leaves missing fields null", () => {
    const merged = mergePages([{ lineItems: [] }]);
    expect(merged).toMatchObject({
      vendor: null,
      receiptDate: null,
      totalCents: null,
      currency: "USD",
      lineItems: [],
    });
  });
});
