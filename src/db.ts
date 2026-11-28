import pg from "pg";

let pool: pg.Pool | null = null;

export function db(): pg.Pool {
  if (!pool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    // Strip sslmode from the URL (pg warns about its semantics) and set TLS explicitly.
    const clean = url.replace(/([?&])sslmode=[^&]*&?/, "$1").replace(/[?&]$/, "");
    pool = new pg.Pool({ connectionString: clean, max: 5, ssl: { rejectUnauthorized: false },
      connectionTimeoutMillis: 15_000, idleTimeoutMillis: 30_000, query_timeout: 120_000 });
    pool.on("error", (e) => console.error("pg pool error:", e.message));
  }
  return pool;
}

export async function closeDb() {
  if (pool) await pool.end();
  pool = null;
}

export async function getCursor(source: string): Promise<string | null> {
  const r = await db().query("SELECT cursor FROM finance.sync_state WHERE source=$1", [source]);
  return r.rows[0]?.cursor ?? null;
}

export async function setCursor(source: string, cursor: string, error: string | null = null) {
  await db().query(
    `INSERT INTO finance.sync_state (source, cursor, last_run, last_error) VALUES ($1,$2,now(),$3)
     ON CONFLICT (source) DO UPDATE SET cursor=EXCLUDED.cursor, last_run=now(), last_error=EXCLUDED.last_error`,
    [source, cursor, error],
  );
}

export async function setError(source: string, error: string) {
  await db().query(
    `INSERT INTO finance.sync_state (source, last_run, last_error) VALUES ($1,now(),$2)
     ON CONFLICT (source) DO UPDATE SET last_run=now(), last_error=EXCLUDED.last_error`,
    [source, error],
  );
}
