import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "aws-lambda";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  batch: vi.fn(),
  transaction: vi.fn(),
  textractSend: vi.fn(),
  replaceLineItems: vi.fn(),
}));

vi.mock("../src/lib/db.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/db.ts")>("../src/lib/db.ts");
  return {
    ...actual,
    dbConfigFromEnv: () => ({ clusterArn: "cluster", secretArn: "secret", database: "db" }),
    Db: class {
      query(...args: unknown[]) { return mocks.query(...args); }
      batch(...args: unknown[]) { return mocks.batch(...args); }
      transaction(...args: unknown[]) { return mocks.transaction(...args); }
    },
  };
});
vi.mock("../src/lib/env.ts", () => ({ requireEnv: () => "receipt-bucket" }));
vi.mock("@aws-sdk/client-textract", async () => {
  const actual = await vi.importActual<typeof import("@aws-sdk/client-textract")>(
    "@aws-sdk/client-textract",
  );
  return {
    ...actual,
    TextractClient: class { send(...args: unknown[]) { return mocks.textractSend(...args); } },
  };
});
vi.mock("../src/lib/receipts.ts", () => ({
  replaceLineItems: (...args: unknown[]) => mocks.replaceLineItems(...args),
}));

let handler: (event: { receiptId: string }, context: Context) => Promise<void>;
const receiptId = "33333333-3333-4333-8333-333333333333";
const context = { getRemainingTimeInMillis: () => 60_000 } as Context;

beforeAll(async () => {
  ({ handler } = await import("../src/handlers/worker.ts"));
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.query.mockResolvedValue([]);
  mocks.batch.mockResolvedValue(undefined);
  mocks.transaction.mockImplementation((fn: (tx: string) => unknown) => fn("tx"));
  mocks.textractSend.mockResolvedValue({
    ExpenseDocuments: [{
      SummaryFields: [
        { Type: { Text: "TOTAL" }, ValueDetection: { Text: "$12.34", Confidence: 99 } },
      ],
      LineItemGroups: [{
        LineItems: [{
          LineItemExpenseFields: [
            { Type: { Text: "ITEM" }, ValueDetection: { Text: "Tea", Confidence: 90 } },
            { Type: { Text: "PRICE" }, ValueDetection: { Text: "$12.34", Confidence: 90 } },
          ],
        }],
      }],
    }],
    $metadata: { requestId: "request" },
  });
  mocks.replaceLineItems.mockResolvedValue(undefined);
});

describe("worker handler", () => {
  it("skips a receipt that is not processing", async () => {
    mocks.query.mockResolvedValueOnce([{ status: "confirmed" }]);
    await handler({ receiptId }, context);
    expect(mocks.textractSend).not.toHaveBeenCalled();
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it("analyzes every image, stores raw OCR, and replaces line items", async () => {
    mocks.query
      .mockResolvedValueOnce([{ status: "processing" }])
      .mockResolvedValueOnce([
        { page: 1, image_key: "receipts/one/1.jpg" },
        { page: 2, image_key: "receipts/one/2.jpg" },
      ])
      .mockResolvedValueOnce([{ id: receiptId }]);
    await handler({ receiptId }, context);

    expect(mocks.textractSend).toHaveBeenCalledTimes(2);
    expect(mocks.batch).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE receipt_images SET ocr_raw"),
      expect.arrayContaining([
        expect.arrayContaining([
          expect.objectContaining({ name: "page" }),
          expect.objectContaining({ name: "raw" }),
        ]),
      ]),
      "tx",
    );
    expect(mocks.replaceLineItems).toHaveBeenCalledWith(
      expect.anything(),
      receiptId,
      [{ description: "Tea", quantity: null, unitPriceCents: null, amountCents: 1234 }],
      "tx",
    );
    expect(mocks.query.mock.calls[2]?.[0]).toContain("status = 'needs_review'");
  });

  it("does not save OCR or line items if the receipt was deleted mid-flight", async () => {
    mocks.query
      .mockResolvedValueOnce([{ status: "processing" }])
      .mockResolvedValueOnce([{ page: 1, image_key: "receipts/one/1.jpg" }])
      .mockResolvedValueOnce([]);
    await handler({ receiptId }, context);
    expect(mocks.batch).not.toHaveBeenCalled();
    expect(mocks.replaceLineItems).not.toHaveBeenCalled();
  });

  it.each([
    ["Textract fails", true],
    ["receipt has no images", false],
  ])("marks failed when %s", async (_label, textractFails) => {
    mocks.query
      .mockResolvedValueOnce([{ status: "processing" }])
      .mockResolvedValueOnce(textractFails ? [{ page: 1, image_key: "receipts/one/1.jpg" }] : []);
    if (textractFails) mocks.textractSend.mockRejectedValueOnce(new Error("Textract failed"));
    await handler({ receiptId }, context);
    expect(mocks.query).toHaveBeenLastCalledWith(
      expect.stringContaining("SET status = 'failed'"),
      expect.any(Array),
    );
  });
});
