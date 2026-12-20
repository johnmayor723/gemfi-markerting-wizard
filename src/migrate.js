import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export async function migrate() {
  const client = new pg.Client({ connectionString: config.migrateUrl });
  await client.connect();
  try {
    await client.query(
      'create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())',
    );
    const done = new Set((await client.query('select name from schema_migrations')).rows.map((r) => r.name));
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(file)) continue;
      await client.query('begin');
      try {
        await client.query(fs.readFileSync(path.join(dir, file), 'utf8'));
        await client.query('insert into schema_migrations(name) values ($1)', [file]);
        await client.query('commit');
        console.log('applied', file);
      } catch (err) {
        await client.query('rollback');
        throw err;
      }
    }
    // The role is created with a development password. In production, APP_DB_PASSWORD replaces it.
    if (process.env.APP_DB_PASSWORD) {
      const { rows } = await client.query("select format('alter role agent_app password %L', $1::text) as q", [process.env.APP_DB_PASSWORD]);
      await client.query(rows[0].q);
      console.log('agent_app password set from APP_DB_PASSWORD');
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  migrate().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
