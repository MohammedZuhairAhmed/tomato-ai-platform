import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb } from './client.ts';

export async function runMigrations(): Promise<void> {
  const { db, pool } = createDb({ max: 1, name: 'migrate', statementTimeoutMs: 120_000 });
  try {
    await db.execute(sql`create extension if not exists vector`);
    await migrate(db, { migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)) });
  } finally {
    await pool.end();
  }
}

// The file name is checked, not `import.meta.url`: inside an app bundle that would be the app itself.
if (/[\\/]migrate\.(ts|js)$/.test(process.argv[1] ?? '')) {
  await runMigrations();
  console.log('Migrations applied.');
}
