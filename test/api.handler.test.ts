import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/lib/http.ts";

const mocks = vi.hoisted(() => ({
  dbQuery: vi.fn(),
  dbBatch: vi.fn(),
  dbTransaction: vi.fn(),
  getReceipt: vi.fn(),
  getLineItems: vi.fn(),
  getImageKeys: vi.fn(),
  getOcrConfidence: vi.fn(),
  findPossibleDuplicates: vi.fn(),
  searchReceipts: vi.fn(),
  replaceLineItems: vi.fn(),
  s3Send: vi.fn(),
  lambdaSend: vi.fn(),
  cognitoSend: vi.fn(),
  signedUrl: vi.fn(),
}));

vi.mock("../src/lib/db.ts", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/db.ts")>("../src/lib/db.ts");
  return {
    ...actual,
    dbConfigFromEnv: () => ({ clusterArn: "cluster", secretArn: "secret", database: "db" }),
    Db: class {
      query(...args: unknown[]) {
        return mocks.dbQuery(...args);
      }
      batch(...args: unknown[]) {
        return mocks.dbBatch(...args);
      }
      transaction(...args: unknown[]) {
        return mocks.dbTransaction(...args);
      }
    },
  };
});

vi.mock("@aws-sdk/client-rds-data", async () => {
  const actual = await vi.importActual<typeof import("@aws-sdk/client-rds-data")>(
    "@aws-sdk/client-rds-data",
  );
  return { ...actual, RDSDataClient: class {} };
});
vi.mock("@aws-sdk/client-s3", async () => {
  const actual = await vi.importActual<typeof import("@aws-sdk/client-s3")>("@aws-sdk/client-s3");
  return { ...actual, S3Client: class { send(...args: unknown[]) { return mocks.s3Send(...args); } } };
});
vi.mock("@aws-sdk/client-lambda", async () => {
  const actual = await vi.importActual<typeof import("@aws-sdk/client-lambda")>(
    "@aws-sdk/client-lambda",
  );
  return { ...actual, LambdaClient: class { send(...args: unknown[]) { return mocks.lambdaSend(...args); } } };
});
vi.mock("@aws-sdk/client-cognito-identity-provider", async () => {
  const actual = await vi.importActual<
    typeof import("@aws-sdk/client-cognito-identity-provider")
  >("@aws-sdk/client-cognito-identity-provider");
  return {
    ...actual,
    CognitoIdentityProviderClient: class {
      send(...args: unknown[]) { return mocks.cognitoSend(...args); }
    },
  };
});
vi.mock("@aws-sdk/s3-request-presigner", () => ({
  getSignedUrl: (...args: unknown[]) => mocks.signedUrl(...args),
}));
vi.mock("../src/lib/receipts.ts", () => ({
  findPossibleDuplicates: (...args: unknown[]) => mocks.findPossibleDuplicates(...args),
  getImageKeys: (...args: unknown[]) => mocks.getImageKeys(...args),
  getLineItems: (...args: unknown[]) => mocks.getLineItems(...args),
  getOcrConfidence: (...args: unknown[]) => mocks.getOcrConfidence(...args),
  getReceipt: (...args: unknown[]) => mocks.getReceipt(...args),
  replaceLineItems: (...args: unknown[]) => mocks.replaceLineItems(...args),
  searchReceipts: (...args: unknown[]) => mocks.searchReceipts(...args),
}));

const householdId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const receiptId = "33333333-3333-4333-8333-333333333333";
const caller = { userId, householdId, email: "allowed@example.com", displayName: "Allowed" };
const receipt = {
  id: receiptId,
  status: "needs_review",
  pageCount: 1,
  vendor: null,
  receiptDate: null,
  subtotalCents: null,
  taxCents: null,
  totalCents: null,
  currency: "USD",
  uploadedBy: userId,
  capturedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

let handler: (event: never) => Promise<{ statusCode?: number; body?: string }>;

beforeAll(async () => {
  vi.stubEnv("DB_CLUSTER_ARN", "cluster");
  vi.stubEnv("DB_SECRET_ARN", "secret");
  vi.stubEnv("RECEIPTS_BUCKET", "receipts");
  vi.stubEnv("WORKER_FUNCTION_NAME", "worker");
  vi.stubEnv("USER_POOL_ID", "pool");
  vi.stubEnv("ALLOWED_EMAILS", "allowed@example.com");
  ({ handler } = await import("../src/handlers/api.ts"));
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbQuery.mockImplementation((sql: string) =>
    sql.includes("FROM users WHERE id")
      ? [{
          id: userId,
          household_id: householdId,
          email: caller.email,
          display_name: caller.displayName,
        }]
      : [],
  );
  mocks.dbBatch.mockResolvedValue(undefined);
  mocks.dbTransaction.mockImplementation((fn: (tx: string) => unknown) => fn("tx"));
  mocks.getReceipt.mockResolvedValue(undefined);
  mocks.getLineItems.mockResolvedValue([]);
  mocks.getImageKeys.mockResolvedValue([]);
  mocks.getOcrConfidence.mockResolvedValue(null);
  mocks.findPossibleDuplicates.mockResolvedValue([]);
  mocks.searchReceipts.mockResolvedValue({ items: [receipt], nextCursor: null });
  mocks.replaceLineItems.mockResolvedValue(undefined);
  mocks.s3Send.mockResolvedValue({});
  mocks.lambdaSend.mockResolvedValue({});
  mocks.signedUrl.mockResolvedValue("https://signed.example/put");
  mocks.cognitoSend.mockResolvedValue({
    UserAttributes: [{ Name: "email", Value: "not-allowed@example.com" }],
  });
});

function event(
  routeKey: string,
  options: { id?: string; body?: unknown; query?: Record<string, string>; claims?: Record<string, unknown> } = {},
) {
  const { id, body, query = {}, claims = { sub: userId } } = options;
  return {
    routeKey,
    pathParameters: id ? { id } : undefined,
    queryStringParameters: query,
    body: body === undefined ? undefined : JSON.stringify(body),
    isBase64Encoded: false,
    requestContext: { authorizer: { jwt: { claims } } },
  } as never;
}

const body = (result: { body?: string }) => JSON.parse(result.body ?? "null") as Record<string, any>;

describe("API handler", () => {
  it("returns 404 for an unknown route", async () => {
    const result = await handler(event("GET /unknown"));
    expect(result.statusCode).toBe(404);
  });

  it("returns 401 for a missing sub claim", async () => {
    const result = await handler(event("GET /me", { claims: {} }));
    expect(result.statusCode).toBe(401);
  });

  it("rejects a caller whose Cognito email is not allowlisted", async () => {
    mocks.dbQuery.mockResolvedValueOnce([]); // no local user row
    const result = await handler(event("GET /me", { claims: { sub: "unlisted-sub" } }));
    expect(result.statusCode).toBe(403);
  });

  it.each(["GET /receipts/{id}", "PATCH /receipts/{id}", "DELETE /receipts/{id}"])(
    "keeps %s scoped to the caller's household and returns 404 when absent",
    async (routeKey) => {
      mocks.getReceipt.mockResolvedValue(undefined);
      const request =
        routeKey.startsWith("PATCH")
          ? event(routeKey, { id: receiptId, body: { vendor: "Store" } })
          : event(routeKey, { id: receiptId });
      const result = await handler(request);
      expect(result.statusCode).toBe(404);
      if (routeKey.startsWith("PATCH")) {
        expect(mocks.dbQuery).toHaveBeenCalledWith(
          expect.stringContaining("household_id = :household"),
          expect.arrayContaining([
            expect.objectContaining({ name: "household", value: { stringValue: householdId } }),
          ]),
          "tx",
        );
      } else {
        expect(mocks.getReceipt).toHaveBeenCalledWith(expect.anything(), householdId, receiptId);
      }
    },
  );

  it("returns the caller and household from GET /me", async () => {
    mocks.dbQuery.mockResolvedValueOnce([{ name: "Home" }]);
    const result = await handler(event("GET /me"));
    expect(result.statusCode).toBe(200);
    expect(body(result)).toEqual({
      user: { id: userId, email: caller.email, displayName: caller.displayName },
      household: { id: householdId, name: "Home" },
    });
  });

  it("creates upload URLs and rejects replacement unless the receipt failed", async () => {
    mocks.signedUrl.mockResolvedValue("https://signed.example/put");
    const result = await handler(
      event("POST /uploads", {
        body: { receiptId, pages: [{ page: 1, sizeBytes: 1200 }] },
      }),
    );
    expect(result.statusCode).toBe(200);
    expect(body(result).uploads[0]).toMatchObject({ page: 1, url: "https://signed.example/put" });
    expect(mocks.getReceipt).toHaveBeenCalledWith(expect.anything(), householdId, receiptId);

    mocks.getReceipt.mockResolvedValueOnce({ ...receipt, status: "needs_review" });
    const conflict = await handler(
      event("POST /uploads", { body: { receiptId, pages: [{ page: 1, sizeBytes: 1200 }] } }),
    );
    expect(conflict.statusCode).toBe(409);
  });

  it.each(["processing", "needs_review", "confirmed"])(
    "returns existing %s receipt idempotently",
    async (status) => {
      mocks.getReceipt.mockResolvedValueOnce({
        ...receipt,
        status,
        updatedAt: new Date().toISOString(),
      });
      const result = await handler(
        event("POST /receipts", {
          body: { id: receiptId, pageCount: 1, capturedAt: "2026-01-01T00:00:00.000Z" },
        }),
      );
      expect(result.statusCode).toBe(200);
      expect(mocks.lambdaSend).not.toHaveBeenCalled();
    },
  );

  it("creates a new receipt and invokes the worker asynchronously", async () => {
    mocks.getReceipt.mockResolvedValueOnce(undefined).mockResolvedValueOnce(receipt);
    const result = await handler(
      event("POST /receipts", {
        body: { id: receiptId, pageCount: 1, capturedAt: "2026-01-01T00:00:00.000Z" },
      }),
    );
    expect(result.statusCode).toBe(202);
    expect(mocks.lambdaSend).toHaveBeenCalledTimes(1);
    expect(mocks.lambdaSend.mock.calls[0]?.[0].input).toMatchObject({
      FunctionName: "worker",
      InvocationType: "Event",
    });
  });

  it.each([
    ["failed", new Date().toISOString()],
    ["processing", new Date(Date.now() - 6 * 60_000).toISOString()],
  ])("retries %s receipts and queues the worker", async (status, updatedAt) => {
    mocks.getReceipt.mockResolvedValueOnce({ ...receipt, status, updatedAt }).mockResolvedValueOnce(receipt);
    const result = await handler(
      event("POST /receipts", {
        body: { id: receiptId, pageCount: 1, capturedAt: "2026-01-01T00:00:00.000Z" },
      }),
    );
    expect(result.statusCode).toBe(202);
    expect(mocks.lambdaSend).toHaveBeenCalledTimes(1);
    expect(mocks.dbQuery).toHaveBeenCalledWith(
      expect.stringContaining("UPDATE receipts SET status = 'processing'"),
      expect.any(Array),
      "tx",
    );
  });

  it("rejects a page-count mismatch and a receipt ID owned by another household", async () => {
    mocks.getReceipt.mockResolvedValueOnce({ ...receipt, status: "failed", pageCount: 2 });
    const mismatch = await handler(
      event("POST /receipts", {
        body: { id: receiptId, pageCount: 1, capturedAt: "2026-01-01T00:00:00.000Z" },
      }),
    );
    expect(mismatch.statusCode).toBe(409);

    mocks.getReceipt.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    const foreignConflict = await handler(
      event("POST /receipts", {
        body: { id: receiptId, pageCount: 1, capturedAt: "2026-01-01T00:00:00.000Z" },
      }),
    );
    expect(foreignConflict.statusCode).toBe(409);
  });

  it("returns 422 when an uploaded page is missing", async () => {
    const { NotFound } = await import("@aws-sdk/client-s3");
    mocks.getReceipt.mockResolvedValueOnce(undefined);
    mocks.s3Send.mockRejectedValueOnce(
      new NotFound({ $metadata: { httpStatusCode: 404 }, message: "Not Found" }),
    );
    const result = await handler(
      event("POST /receipts", {
        body: { id: receiptId, pageCount: 1, capturedAt: "2026-01-01T00:00:00.000Z" },
      }),
    );
    expect(result.statusCode).toBe(422);
    expect(body(result).error.code).toBe("images_missing");
  });

  it("accepts negative search bounds and returns matching receipts", async () => {
    const result = await handler(
      event("GET /receipts", { query: { minTotal: "-500", maxTotal: "-1" } }),
    );
    expect(result.statusCode).toBe(200);
    expect(mocks.searchReceipts).toHaveBeenCalledWith(
      expect.anything(),
      householdId,
      expect.objectContaining({ minTotal: -500, maxTotal: -1 }),
    );
  });

  it("returns 409 while a receipt is processing during PATCH", async () => {
    mocks.dbQuery.mockResolvedValueOnce([{ status: "processing" }]);
    const result = await handler(
      event("PATCH /receipts/{id}", { id: receiptId, body: { vendor: "Updated" } }),
    );
    expect(result.statusCode).toBe(409);
  });

  it("updates receipt fields and line items", async () => {
    mocks.dbQuery.mockResolvedValueOnce([{ status: "needs_review" }]);
    mocks.getReceipt.mockResolvedValue({ ...receipt, vendor: "Updated" });
    mocks.getLineItems.mockResolvedValue([{ description: "Tea", quantity: 1, amountCents: 250 }]);
    const result = await handler(
      event("PATCH /receipts/{id}", {
        id: receiptId,
        body: {
          vendor: "Updated",
          lineItems: [{ description: "Tea", quantity: 1, unitPriceCents: 250, amountCents: 250 }],
        },
      }),
    );
    expect(result.statusCode).toBe(200);
    expect(mocks.replaceLineItems).toHaveBeenCalledWith(
      expect.anything(),
      receiptId,
      [{ description: "Tea", quantity: 1, unitPriceCents: 250, amountCents: 250 }],
      "tx",
    );
  });

  it("deletes the receipt and its S3 objects", async () => {
    mocks.getReceipt.mockResolvedValueOnce(receipt);
    mocks.getImageKeys.mockResolvedValue([{ page: 1, imageKey: "receipts/home/id/1.jpg" }]);
    const result = await handler(event("DELETE /receipts/{id}", { id: receiptId }));
    expect(result.statusCode).toBe(204);
    expect(mocks.dbQuery).toHaveBeenCalledWith(
      expect.stringContaining("DELETE FROM receipts"),
      expect.arrayContaining([
        expect.objectContaining({ name: "household", value: { stringValue: householdId } }),
      ]),
    );
    expect(mocks.s3Send).toHaveBeenCalled();
  });

  it("returns 503 when Aurora remains in its resuming state", async () => {
    mocks.getReceipt.mockRejectedValueOnce(
      new HttpError(
        503,
        "database_resuming",
        "The database is waking up. Please try again in a few seconds.",
      ),
    );
    const result = await handler(event("GET /receipts/{id}", { id: receiptId }));
    expect(result.statusCode).toBe(503);
    expect(body(result)).toEqual({
      error: {
        code: "database_resuming",
        message: "The database is waking up. Please try again in a few seconds.",
      },
    });
  });
});
