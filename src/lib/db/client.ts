import fs from "node:fs";
import path from "node:path";
import {
  neon,
  Pool,
  type NeonQueryFunction,
  type PoolClient,
} from "@neondatabase/serverless";

export type QueryResultRow = Record<string, unknown>;

export interface DbQueryResult<T = QueryResultRow> {
  rows: T[];
  rowCount: number;
}

export interface DbExecutor {
  query<T = QueryResultRow>(
    sql: string,
    params?: unknown[]
  ): Promise<DbQueryResult<T>>;
  exec(sql: string): Promise<void>;
}

interface PgliteClientLike {
  waitReady: Promise<void>;
  query<T = QueryResultRow>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; affectedRows?: number }>;
  exec(sql: string): Promise<void>;
  transaction<T>(
    fn: (tx: {
      query<R = QueryResultRow>(
        sql: string,
        params?: unknown[]
      ): Promise<{ rows: R[]; affectedRows?: number }>;
      exec(sql: string): Promise<void>;
    }) => Promise<T>
  ): Promise<T>;
  close(): Promise<void>;
}

export type DbMode = "NEON_POOL" | "LOCAL_POSTGRES";

declare global {
  var __clinicalNeonPool: Pool | undefined;
  var __clinicalNeonHttp: NeonQueryFunction<false, true> | undefined;
  var __clinicalPglite: PgliteClientLike | undefined;
  var __clinicalDbInitPromise: Promise<void> | undefined;
}

function isProductionDbRequired(): boolean {
  if (process.env.VERCEL === "1") {
    return true;
  }
  return (
    process.env.NODE_ENV === "production" && process.env.FORCE_PGLITE !== "1"
  );
}

function getDatabaseUrl(): string | null {
  if (process.env.FORCE_PGLITE === "1" && process.env.VERCEL !== "1") {
    return null;
  }
  const url = process.env.DATABASE_URL?.trim();
  if (!url) return null;
  if (!url.startsWith("postgres://") && !url.startsWith("postgresql://")) {
    return null;
  }
  return url;
}

export function getDbMode(): DbMode {
  const url = getDatabaseUrl();
  if (url) {
    return "NEON_POOL";
  }
  if (isProductionDbRequired()) {
    throw new Error(
      "CONFIG_ERROR: DATABASE_URL no esta configurada en produccion. Se bloquea fallback a PGlite para evitar perdida de datos."
    );
  }
  return "LOCAL_POSTGRES";
}

function getNeonHttp(): NeonQueryFunction<false, true> {
  const url = getDatabaseUrl();
  if (!url) {
    throw new Error(
      isProductionDbRequired()
        ? "CONFIG_ERROR: DATABASE_URL no esta configurada en produccion. Se bloquea fallback a PGlite para evitar perdida de datos."
        : "DATABASE_URL no configurado para Neon HTTP."
    );
  }
  if (!globalThis.__clinicalNeonHttp) {
    globalThis.__clinicalNeonHttp = neon(url, { fullResults: true });
  }
  return globalThis.__clinicalNeonHttp;
}

function getNeonPool(): Pool {
  const url = getDatabaseUrl();
  if (!url) {
    throw new Error(
      isProductionDbRequired()
        ? "CONFIG_ERROR: DATABASE_URL no esta configurada en produccion. Se bloquea fallback a PGlite para evitar perdida de datos."
        : "DATABASE_URL no configurado para Neon Pool."
    );
  }
  if (!globalThis.__clinicalNeonPool) {
    const pool = new Pool({
      connectionString: url,
      max: 2,
      idleTimeoutMillis: 2000,
      connectionTimeoutMillis: 10000,
      statement_timeout: 8000,
    });
    pool.on("error", () => {
      // Evita caida del proceso Node si Neon cierra un socket inactivo
    });
    globalThis.__clinicalNeonPool = pool;
  }
  return globalThis.__clinicalNeonPool;
}

async function getPgliteInstance(): Promise<PgliteClientLike> {
  if (isProductionDbRequired()) {
    throw new Error(
      "CONFIG_ERROR: DATABASE_URL no esta configurada en produccion. Se bloquea carga de PGlite."
    );
  }
  if (!globalThis.__clinicalPglite) {
    const customDir = process.env.CLINICAL_PGDATA_DIR?.trim();
    const dataDir = customDir
      ? customDir
      : path.resolve(process.cwd(), ".pgdata", "clinical-care-db");
    fs.mkdirSync(path.dirname(dataDir), { recursive: true });
    const { PGlite } = await import("@electric-sql/pglite");
    globalThis.__clinicalPglite = new PGlite(
      dataDir
    ) as unknown as PgliteClientLike;
  }
  return globalThis.__clinicalPglite;
}

function wrapPoolClient(client: PoolClient | Pool): DbExecutor {
  return {
    async query<T = QueryResultRow>(
      sql: string,
      params?: unknown[]
    ): Promise<DbQueryResult<T>> {
      const result = await client.query<QueryResultRow>(sql, params);
      return {
        rows: result.rows as unknown as T[],
        rowCount: result.rowCount ?? result.rows.length,
      };
    },
    async exec(sql: string): Promise<void> {
      await client.query(sql);
    },
  };
}

function wrapPglite(instance: PgliteClientLike): DbExecutor {
  return {
    async query<T = QueryResultRow>(
      sql: string,
      params?: unknown[]
    ): Promise<DbQueryResult<T>> {
      const result = await instance.query<T>(sql, params);
      return {
        rows: result.rows,
        rowCount: result.affectedRows ?? result.rows.length,
      };
    },
    async exec(sql: string): Promise<void> {
      await instance.exec(sql);
    },
  };
}

export async function getRawExecutor(): Promise<DbExecutor> {
  if (getDbMode() === "NEON_POOL") {
    return {
      async query<T = QueryResultRow>(
        sql: string,
        params?: unknown[]
      ): Promise<DbQueryResult<T>> {
        const result = await getNeonHttp().query(sql, params ?? []);
        return {
          rows: result.rows as unknown as T[],
          rowCount: result.rowCount ?? result.rows.length,
        };
      },
      async exec(sql: string): Promise<void> {
        await getNeonPool().query(sql);
      },
    };
  }
  const pglite = await getPgliteInstance();
  await pglite.waitReady;
  return wrapPglite(pglite);
}

export async function runSchemaAndTriggers(executor: DbExecutor): Promise<void> {
  const dbDir = path.resolve(process.cwd(), "src", "lib", "db");
  const schemaSql = fs.readFileSync(path.join(dbDir, "schema.sql"), "utf8");
  const triggersSql = fs.readFileSync(path.join(dbDir, "triggers.sql"), "utf8");

  await executor.exec(schemaSql);
  await executor.exec(triggersSql);
}

export async function initializeDatabaseSchemaAndSeed(): Promise<void> {
  const executor = await getRawExecutor();
  await runSchemaAndTriggers(executor);
  const { seedClinicalDatabaseIfEmpty } = await import("./seed");
  await seedClinicalDatabaseIfEmpty(executor);
}

export async function ensureInitialized(): Promise<void> {
  if (isProductionDbRequired() && process.env.AUTO_INIT_DB !== "1") {
    return;
  }
  if (!globalThis.__clinicalDbInitPromise) {
    globalThis.__clinicalDbInitPromise = initializeDatabaseSchemaAndSeed().catch(
      (err) => {
        globalThis.__clinicalDbInitPromise = undefined;
        throw err;
      }
    );
  }
  await globalThis.__clinicalDbInitPromise;
}

export async function query<T = QueryResultRow>(
  sql: string,
  params?: unknown[]
): Promise<DbQueryResult<T>> {
  await ensureInitialized();
  const executor = await getRawExecutor();
  return executor.query<T>(sql, params);
}

export async function withTransaction<T>(
  fn: (tx: DbExecutor) => Promise<T>
): Promise<T> {
  await ensureInitialized();
  if (getDbMode() === "NEON_POOL") {
    const pool = getNeonPool();
    const client = await pool.connect();
    let txFailed = false;
    try {
      await client.query("BEGIN");
      const result = await fn(wrapPoolClient(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      txFailed = true;
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignorar error de rollback si la conexion ya fue cerrada
      }
      throw error;
    } finally {
      client.release(txFailed);
    }
  } else {
    const pglite = await getPgliteInstance();
    await pglite.waitReady;
    return pglite.transaction(async (tx) => {
      return fn({
        async query<R = QueryResultRow>(
          sql: string,
          params?: unknown[]
        ): Promise<DbQueryResult<R>> {
          const res = await tx.query<R>(sql, params);
          return {
            rows: res.rows,
            rowCount: res.affectedRows ?? res.rows.length,
          };
        },
        async exec(sql: string): Promise<void> {
          await tx.exec(sql);
        },
      });
    });
  }
}

export async function closeDbForTests(): Promise<void> {
  if (globalThis.__clinicalNeonPool) {
    await globalThis.__clinicalNeonPool.end();
    globalThis.__clinicalNeonPool = undefined;
  }
  globalThis.__clinicalNeonHttp = undefined;
  if (globalThis.__clinicalPglite) {
    await globalThis.__clinicalPglite.close();
    globalThis.__clinicalPglite = undefined;
  }
  globalThis.__clinicalDbInitPromise = undefined;
}
