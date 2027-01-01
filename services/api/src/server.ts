import { loadConfig } from './config.ts';
import type { Config } from './config.ts';
import { createStore } from './store/index.ts';
import type { Store } from './store/index.ts';
import { createApp } from './app.ts';

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

let store: Store;
try {
  store = await createStore(config);
} catch (err) {
  // Never print the connection string; driver errors do not include credentials.
  console.error(`Database initialisation failed (${config.databaseDriver}): ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
const { app, services } = createApp(store, config);

const server = app.listen(config.port, (err?: Error) => {
  if (err) {
    // Such as EADDRINUSE: another process already uses the port.
    services.log.error('api_start_failed', { port: config.port, err: String(err) });
    void store.close().finally(() => process.exit(1));
    return;
  }
  services.log.info('api_started', {
    port: config.port, env: config.env, database: config.databaseDriver,
    ...(config.databaseDriver === 'sqlite' ? { path: config.databasePath } : { dbName: config.mongodbDbName }),
  });
});

// Retention (RETENTION_DAYS, REQUEST_LOG_MAX_ROWS): at start, then every hour.
const purge = () => store.purgeExpired(new Date()).then(
  (deleted) => services.log.info('retention_purge', deleted),
  (err) => services.log.error('retention_purge_failed', { err: String(err) }),
);
void purge();
setInterval(purge, 3_600_000).unref();

function shutdown(signal: string) {
  services.log.info('api_stopping', { signal });
  server.close(() => {
    store.close().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
