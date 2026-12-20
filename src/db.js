import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

// Runs fn inside a transaction scoped to one workspace. Row-level security
// reads app.workspace_id, so nothing inside fn can touch another tenant's rows.
export async function withWorkspace(workspaceId, fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('app.workspace_id', $1, true)", [workspaceId]);
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// For global writes that no single client owns (for example a platform-wide
// do-not-contact entry). Only admin routes call this.
export async function withAdmin(fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('app.admin', '1', true)");
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
