// Thin wrapper around the RDS Data API. Aurora pauses at 0 ACU when idle, so the
// first call after a pause fails with DatabaseResumingException; retry until it wakes.
import {
  BeginTransactionCommand,
  CommitTransactionCommand,
  DatabaseResumingException,
  ExecuteStatementCommand,
  RDSDataClient,
  RollbackTransactionCommand,
  type SqlParameter,
} from "@aws-sdk/client-rds-data";

export interface DbConfig {
  clusterArn: string;
  secretArn: string;
  database: string;
}

export type Row = Record<string, unknown>;

const RESUME_RETRY_DELAY_MS = 2_000;
const RESUME_MAX_WAIT_MS = 45_000;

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
  ) {}

  /** Runs one statement and returns its rows as plain objects keyed by column name. */
  async query<T extends Row = Row>(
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
    const deadline = Date.now() + RESUME_MAX_WAIT_MS;
    for (;;) {
      try {
        return await call();
      } catch (err) {
        if (!(err instanceof DatabaseResumingException) || Date.now() >= deadline) throw err;
        await new Promise((r) => setTimeout(r, RESUME_RETRY_DELAY_MS));
      }
    }
  }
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
