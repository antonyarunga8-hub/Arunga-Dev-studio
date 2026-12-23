import { loadConfig } from './config.ts';
import type { Config } from './config.ts';
import { openDatabase } from './db/database.ts';
import { createApp } from './app.ts';

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
const db = openDatabase(config.databasePath);
const { app, services } = createApp(db, config);

const server = app.listen(config.port, () => {
  services.log.info('api_started', { port: config.port, env: config.env, database: config.databasePath });
});

function shutdown(signal: string) {
  services.log.info('api_stopping', { signal });
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
