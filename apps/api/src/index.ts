import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { SeraEngine } from '@sera/engine';
import { buildServer } from './server.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

function loadDevEnv(): void {
  if (process.env.NODE_ENV === 'production') return;
  const envPath = join(import.meta.dirname, '..', '.env');
  if (!existsSync(envPath)) return;
  loadEnvFile(envPath);
  console.warn(`[sera] loaded ${envPath}`);
}

async function main(): Promise<void> {
  loadDevEnv();
  const engine = await SeraEngine.create();
  const app = await buildServer(engine);

  const workerHandle = engine.config.embeddedWorker ? engine.startWorker() : undefined;

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    engine.logger.info({ signal }, 'shutting down');
    const forceExit = setTimeout(() => {
      engine.logger.warn({ signal }, 'shutdown deadline exceeded; forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();
    void (async () => {
      await Promise.allSettled([
        app.close(),
        workerHandle ? workerHandle.close() : Promise.resolve(),
      ]);
      await engine.close().catch(() => undefined);
      clearTimeout(forceExit);
      process.exit(0);
    })();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await app.listen({ host: engine.config.host, port: engine.config.port });
  engine.logger.info(
    {
      port: engine.config.port,
      queue: engine.backend.driver,
      worker: engine.config.embeddedWorker ? 'embedded' : 'external',
    },
    'SERA.toolkit API listening',
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
