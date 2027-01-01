import express from 'express';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import helmet from 'helmet';
import type { Config } from './config.ts';
import type { Store } from './store/types.ts';
import type { Services } from './lib/context.ts';
import { createLogger } from './lib/logger.ts';
import { AppError } from './lib/errors.ts';
import { REGISTRY } from './lib/route.ts';
import { errorHandler, loadSession, originGuard, rateLimiter, requestContext, requestLog } from './middleware/core.ts';
import { authRouter } from './modules/auth.ts';
import { usersRouter } from './modules/users.ts';
import { organizationsRouter } from './modules/organizations.ts';
import { projectsRouter } from './modules/projects.ts';
import { adminRouter } from './modules/admin.ts';
import { buildOpenApi } from './openapi.ts';

export function createApp(store: Store, config: Config) {
  const services: Services = { store, config, log: createLogger(config.logLevel) };
  const app = express();
  app.locals.log = services.log;
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy > 0 ? config.trustProxy : false);

  const routers = [authRouter, usersRouter, organizationsRouter, projectsRouter, adminRouter].map((f) => f(services));
  const authLimitedPaths = REGISTRY.filter((r) => r.rateLimit === 'auth' && !r.path.includes(':')).map((r) => r.path);

  app.use(requestContext);
  app.use(helmet());
  app.use(requestLog(services));
  app.use('/api', rateLimiter(config.rateLimits.generalPerMinute, 'general'));
  app.use(authLimitedPaths, rateLimiter(config.rateLimits.authPerMinute, 'auth'));
  app.use(express.json({ limit: '100kb' }));
  app.use(originGuard(services));
  app.use(loadSession(services));

  app.get('/api/v1/openapi.json', (_req, res) => { res.json(buildOpenApi()); });
  for (const r of routers) app.use(r);

  // Optional: serve the built web app from the same origin so the session cookie
  // stays first-party (SameSite=Lax) without relaxing CORS or cookie settings.
  if (config.webDistPath) {
    const dist = resolve(config.webDistPath);
    if (!existsSync(join(dist, 'index.html'))) throw new Error(`WEB_DIST_PATH has no index.html: ${dist}`);
    app.use(express.static(dist, { index: false, maxAge: '1h', setHeaders: (res, path) => {
      if (path.includes(`${join('assets', '')}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } }));
    app.get(/^(?!\/api(\/|$)).*/, (req, res, next) => {
      if (!req.accepts('html')) return next();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(join(dist, 'index.html'));
    });
  }

  app.use((req, _res, next) => next(new AppError(404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`)));
  app.use(errorHandler(services));
  return { app, services };
}
