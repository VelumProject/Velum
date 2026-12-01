import type { Server } from 'node:http';
import type { Registry } from 'prom-client';
import { createLogger, type Logger } from './logger.ts';
import { createRegistry } from './metrics.ts';
import { Readiness, startOpsServer } from './ops-server.ts';
import { initTracing, type Tracing } from './tracing.ts';

export interface ServiceRuntime {
  service: string;
  logger: Logger;
  registry: Registry;
  readiness: Readiness;
  onShutdown(fn: () => Promise<void> | void): void;
  start(): Promise<void>;
}

/**
 * Common boot sequence for every service: tracing -> logger -> metrics -> ops server -> graceful shutdown.
 */
export async function createRuntime(opts: {
  service: string;
  env: { LOG_LEVEL: string; METRICS_PORT: number; BUILD_SHA: string; OTEL_EXPORTER_OTLP_ENDPOINT?: string | undefined };
}): Promise<ServiceRuntime> {
  const tracing: Tracing = await initTracing({ service: opts.service, version: opts.env.BUILD_SHA, endpoint: opts.env.OTEL_EXPORTER_OTLP_ENDPOINT });
  const logger = createLogger({ service: opts.service, level: opts.env.LOG_LEVEL, base: { build: opts.env.BUILD_SHA } });
  const registry = createRegistry(opts.service);
  const readiness = new Readiness();
  const hooks: Array<() => Promise<void> | void> = [];
  let ops: Server | undefined;
  let stopping = false;

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    for (const fn of hooks.reverse()) {
      try {
        await fn();
      } catch (err) {
        logger.error({ err }, 'shutdown hook failed');
      }
    }
    ops?.close();
    await tracing.shutdown().catch(() => {});
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled rejection'));

  return {
    service: opts.service,
    logger,
    registry,
    readiness,
    onShutdown: (fn) => hooks.push(fn),
    start: async () => {
      ops = await startOpsServer({ port: opts.env.METRICS_PORT, registry, readiness });
      logger.info({ port: opts.env.METRICS_PORT }, 'ops server listening');
    },
  };
}
