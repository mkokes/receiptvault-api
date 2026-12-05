import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "aws-lambda";

const mocks = vi.hoisted(() => ({ query: vi.fn(), s3Send: vi.fn() }));

vi.mock("../src/lib/db.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/db.ts")>("../src/lib/db.ts");
  return {
    ...actual,
    dbConfigFromEnv: () => ({ clusterArn: "cluster", secretArn: "secret", database: "db" }),
    Db: class { query(...args: unknown[]) { return mocks.query(...args); } },
  };
});
vi.mock("../src/lib/env.ts", () => ({ requireEnv: () => "receipt-bucket" }));
vi.mock("@aws-sdk/client-s3", async () => {
  const actual = await vi.importActual<typeof import("@aws-sdk/client-s3")>("@aws-sdk/client-s3");
  return { ...actual, S3Client: class { send(...args: unknown[]) { return mocks.s3Send(...args); } } };
});

let handler: (_event: unknown, context: Context) => Promise<{ deleted: number }>;

beforeAll(async () => {
  ({ handler } = await import("../src/handlers/retention.ts"));
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.query.mockResolvedValue([]);
  mocks.s3Send.mockResolvedValue({});
});

describe("retention handler", () => {
  it("deletes old receipts' S3 objects before deleting DB rows", async () => {
    const oldReceipt = "11111111-1111-4111-8111-111111111111";
    mocks.query
      .mockResolvedValueOnce([{ id: oldReceipt, image_keys: "receipts/old/1.jpg,receipts/old/2.jpg" }])
      .mockResolvedValueOnce([]);
    const result = await handler({}, { getRemainingTimeInMillis: () => 60_000 } as Context);

    expect(result).toEqual({ deleted: 1 });
    expect(mocks.s3Send).toHaveBeenCalledTimes(1);
    expect(mocks.query.mock.calls[1]?.[0]).toContain("DELETE FROM receipts");
    expect(mocks.s3Send.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.query.mock.invocationCallOrder[1]!,
    );
    expect(mocks.s3Send.mock.calls[0]?.[0].input.Delete.Objects).toHaveLength(2);
  });

  it("skips failed S3 owners, deletes only successful rows, and passes skip IDs onward", async () => {
    const failed = "11111111-1111-4111-8111-111111111111";
    const succeeded = "22222222-2222-4222-8222-222222222222";
    mocks.query
      .mockResolvedValueOnce([
        { id: failed, image_keys: "receipts/fail/1.jpg" },
        { id: succeeded, image_keys: "receipts/good/1.jpg" },
      ])
      .mockResolvedValueOnce([]);
    mocks.s3Send.mockResolvedValueOnce({
      Errors: [{ Key: "receipts/fail/1.jpg", Code: "AccessDenied", Message: "blocked" }],
    });

    const result = await handler({}, { getRemainingTimeInMillis: () => 60_000 } as Context);
    expect(result).toEqual({ deleted: 1 });
    expect(mocks.query.mock.calls[0]?.[1]).toEqual([
      expect.objectContaining({ name: "skip", value: { stringValue: "" } }),
    ]);
    expect(mocks.query.mock.calls[1]?.[0]).toContain("DELETE FROM receipts");
    expect(mocks.query.mock.calls[1]?.[1]).toEqual([
      expect.objectContaining({ name: "ids", value: { stringValue: succeeded } }),
    ]);
    expect(mocks.query.mock.calls[2]?.[0]).toContain("NOT (r.id = ANY");
    expect(mocks.query.mock.calls[2]?.[1]).toEqual([
      expect.objectContaining({ name: "skip", value: { stringValue: failed } }),
    ]);
  });

  it("honors the minimum remaining-time reserve", async () => {
    const result = await handler({}, { getRemainingTimeInMillis: () => 30_000 } as Context);
    expect(result).toEqual({ deleted: 0 });
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
