declare module "pg" {
  export class Pool {
    constructor(options?: { connectionString?: string; max?: number });
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      values?: unknown[]
    ): Promise<{ rows: Row[]; rowCount: number | null }>;
    connect(): Promise<{
      query<Row extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        values?: unknown[]
      ): Promise<{ rows: Row[]; rowCount: number | null }>;
      release(): void;
    }>;
    end(): Promise<void>;
  }
}
