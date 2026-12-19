import { join } from 'node:path';
import { ROOT, loadVars, resolveDatabasePath } from './config';
import { migrateDatabase, openLocalDatabase } from './sqlite';

const dbPath = resolveDatabasePath(loadVars());
const database = openLocalDatabase(dbPath);
try {
  const applied = migrateDatabase(database, join(ROOT, 'migrations'));
  console.log(applied.length > 0 ? `Applied migrations: ${applied.join(', ')}` : 'No pending migrations.');
  console.log(`SQLite database: ${dbPath}`);
} finally {
  database.close();
}
