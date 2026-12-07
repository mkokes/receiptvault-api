import {
  DatabaseResumingException,
  type RDSDataClient,
} from "@aws-sdk/client-rds-data";
import { describe, expect, it, vi } from "vitest";
import { Db } from "../src/lib/db.ts";
import { errorResponse, HttpError } from "../src/lib/http.ts";

const config = { clusterArn: "cluster", secretArn: "secret", database: "receipts" };
const resuming = () =>
  new DatabaseResumingException({ $metadata: { httpStatusCode: 400 }, message: "warming" });

describe("Db Aurora resume retry", () => {
  it("retries DatabaseResumingException and succeeds when the API recovers", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(resuming())
      .mockRejectedValueOnce(resuming())
      .mockResolvedValue({ formattedRecords: '[{"ready":true}]' });
    const db = new Db(config, { send } as unknown as RDSDataClient, {
      maxResumeWaitMs: 100,
      retryDelayMs: 0,
    });

    await expect(db.query("SELECT true")).resolves.toEqual([{ ready: true }]);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("throws a structured 503 after the clamped wait budget", async () => {
    let now = 0;
    const waits: number[] = [];
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubGlobal(
      "setTimeout",
      ((callback: () => void, delay = 0) => {
        waits.push(delay);
        now += delay;
        callback();
        return 0;
      }) as unknown as typeof setTimeout,
    );
    const send = vi.fn().mockRejectedValue(resuming());
    const db = new Db(config, { send } as unknown as RDSDataClient, {
      maxResumeWaitMs: 60_000,
      retryDelayMs: 40_000,
    });

    const error = await db.query("SELECT true").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({
      status: 503,
      code: "database_resuming",
      message: "The database is waking up. Please try again in a few seconds.",
    });
    expect(waits).toEqual([25_000]);
    expect(errorResponse(error)).toEqual({
      statusCode: 503,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        error: {
          code: "database_resuming",
          message: "The database is waking up. Please try again in a few seconds.",
        },
      }),
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rethrows non-resuming errors immediately", async () => {
    const failure = new Error("permission denied");
    const send = vi.fn().mockRejectedValue(failure);
    const db = new Db(config, { send } as unknown as RDSDataClient, {
      maxResumeWaitMs: 10_000,
      retryDelayMs: 0,
    });

    await expect(db.query("SELECT true")).rejects.toBe(failure);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
