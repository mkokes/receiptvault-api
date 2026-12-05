// Thin wrapper around the RDS Data API. Aurora pauses at 0 ACU when idle, so the
// first call after a pause fails with DatabaseResumingException; retry until it wakes.
import {
  BatchExecuteStatementCommand,
  BeginTransactionCommand,
  CommitTransactionCommand,
  DatabaseResumingException,
  ExecuteStatementCommand,
  RDSDataClient,
  RollbackTransactionCommand,
  type SqlParameter,
} from "@aws-sdk/client-rds-data";
import { HttpError } from "./http.ts";

export interface DbConfig {
  clusterArn: string;
  secretArn: string;
  database: string;
}

export type Row = Record<string, unknown>;

const RESUME_RETRY_DELAY_MS = 2_000;
const MAX_RESUME_WAIT_MS = 25_000;

export interface DbOptions {
  maxResumeWaitMs?: number;
  retryDelayMs?: number;
}

export function dbConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DbConfig {
  const clusterArn = env.DB_CLUSTER_ARN;
  const secretArn = env.DB_SECRET_ARN;
  const database = env.DB_NAME ?? "receiptvault";
  if (!clusterArn || !secretArn) {
    throw new Error("DB_CLUSTER_ARN and DB_SECRET_ARN must be set");
  }
  return { clusterArn, secretArn, database };
}

export class Db {
  constructor(
    private readonly config: DbConfig,
    private readonly client = new RDSDataClient({}),
    options: DbOptions = {},
  ) {
    this.maxResumeWaitMs = clamp(options.maxResumeWaitMs ?? MAX_RESUME_WAIT_MS, MAX_RESUME_WAIT_MS);
    this.retryDelayMs = Number.isFinite(options.retryDelayMs)
      ? Math.max(0, options.retryDelayMs!)
      : RESUME_RETRY_DELAY_MS;
  }

  private readonly maxResumeWaitMs: number;
  private readonly retryDelayMs: number;

  /** Runs one statement and returns its rows as plain objects keyed by column name. */
  async query<T extends object = Row>(
    sql: string,
    parameters: SqlParameter[] = [],
    transactionId?: string,
  ): Promise<T[]> {
    const result = await this.withResumeRetry(() =>
      this.client.send(
        new ExecuteStatementCommand({
          resourceArn: this.config.clusterArn,
          secretArn: this.config.secretArn,
          database: this.config.database,
          sql,
          parameters,
          transactionId,
          formatRecordsAs: "JSON",
        }),
      ),
    );
    return result.formattedRecords ? (JSON.parse(result.formattedRecords) as T[]) : [];
  }

  /** Runs one statement once per parameter set, e.g. a multi-row insert. */
  async batch(sql: string, parameterSets: SqlParameter[][], transactionId?: string): Promise<void> {
    if (parameterSets.length === 0) return;
    await this.withResumeRetry(() =>
      this.client.send(
        new BatchExecuteStatementCommand({
          resourceArn: this.config.clusterArn,
          secretArn: this.config.secretArn,
          database: this.config.database,
          sql,
          parameterSets,
          transactionId,
        }),
      ),
    );
  }

  /** Runs fn inside a transaction, committing on success and rolling back on error. */
  async transaction<T>(fn: (transactionId: string) => Promise<T>): Promise<T> {
    const { transactionId } = await this.withResumeRetry(() =>
      this.client.send(
        new BeginTransactionCommand({
          resourceArn: this.config.clusterArn,
          secretArn: this.config.secretArn,
          database: this.config.database,
        }),
      ),
    );
    if (!transactionId) throw new Error("Data API returned no transaction ID");

    try {
      const value = await fn(transactionId);
      await this.client.send(
        new CommitTransactionCommand({
          resourceArn: this.config.clusterArn,
          secretArn: this.config.secretArn,
          transactionId,
        }),
      );
      return value;
    } catch (err) {
      await this.client
        .send(
          new RollbackTransactionCommand({
            resourceArn: this.config.clusterArn,
            secretArn: this.config.secretArn,
            transactionId,
          }),
        )
        .catch(() => undefined);
      throw err;
    }
  }

  private async withResumeRetry<T>(call: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + this.maxResumeWaitMs;
    for (;;) {
      try {
        return await call();
      } catch (err) {
        if (!(err instanceof DatabaseResumingException)) throw err;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw databaseResumingError();
        await new Promise((r) => setTimeout(r, Math.min(this.retryDelayMs, remaining)));
        if (Date.now() >= deadline) throw databaseResumingError();
      }
    }
  }
}

function clamp(value: number, maximum: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(value, maximum)) : maximum;
}

function databaseResumingError(): HttpError {
  return new HttpError(
    503,
    "database_resuming",
    "The database is waking up. Please try again in a few seconds.",
  );
}

/** Helpers for building typed Data API parameters. */
export const param = {
  text: (name: string, value: string | null): SqlParameter =>
    value === null ? { name, value: { isNull: true } } : { name, value: { stringValue: value } },
  uuid: (name: string, value: string | null): SqlParameter =>
    value === null
      ? { name, value: { isNull: true } }
      : { name, value: { stringValue: value }, typeHint: "UUID" },
  int: (name: string, value: number | null): SqlParameter =>
    value === null ? { name, value: { isNull: true } } : { name, value: { longValue: value } },
  decimal: (name: string, value: number | null): SqlParameter =>
    value === null
      ? { name, value: { isNull: true } }
      : { name, value: { stringValue: String(value) }, typeHint: "DECIMAL" },
  date: (name: string, value: string | null): SqlParameter =>
    value === null
      ? { name, value: { isNull: true } }
      : { name, value: { stringValue: value }, typeHint: "DATE" },
  /** Accepts any ISO 8601 timestamp; the Data API wants UTC as "YYYY-MM-DD HH:MM:SS.FFF". */
  timestamp: (name: string, value: string | null): SqlParameter =>
    value === null
      ? { name, value: { isNull: true } }
      : {
          name,
          value: { stringValue: new Date(value).toISOString().replace("T", " ").replace("Z", "") },
          typeHint: "TIMESTAMP",
        },
  json: (name: string, value: unknown): SqlParameter =>
    value === null || value === undefined
      ? { name, value: { isNull: true } }
      : { name, value: { stringValue: JSON.stringify(value) }, typeHint: "JSON" },
};
