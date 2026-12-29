import { readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ApiErrorBody, ErrorCode } from '@sera/contracts/types';
import type { SeraEngine } from '@sera/engine';
import { totalUsage, USAGE_RETENTION_DAYS } from '@sera/engine';
import { checkAdminAuth } from '../plugins/admin-auth.js';

function adminError(code: ErrorCode, message: string): ApiErrorBody {
  return { error: { code, message, retryable: false } };
}

const usageQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(USAGE_RETENTION_DAYS).default(7),
});

const reportsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const reportParamsSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
});

const denylistCreateSchema = z.object({
  type: z.enum(['host', 'url']),
  target: z.string().trim().min(1).max(2048),
  reason: z.string().trim().min(1).max(500).default('Administrative block'),
});

const denylistParamsSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
});

function resolveReportFile(dataDir: string | undefined, id: string): string | undefined {
  if (!dataDir) return undefined;
  const reportsDir = resolve(dataDir, 'reports');
  const filePath = resolve(reportsDir, `${id}.json`);
  if (!filePath.startsWith(reportsDir + sep)) return undefined;
  return filePath;
}

export function registerAdminRoutes(app: FastifyInstance, engine: SeraEngine): void {
  const { config } = engine;
  const adminToken = config.adminToken;
  if (!adminToken) return;

  const adminRouteOptions = {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    preHandler: async (request: FastifyRequest, reply: FastifyReply) => {
      if (!checkAdminAuth(request.headers.authorization, adminToken)) {
        return reply.status(401).send(adminError('NOT_FOUND', 'Not found.'));
      }
      return undefined;
    },
  };

  app.get('/api/admin/usage', adminRouteOptions, async (request, reply) => {
    const { days } = usageQuerySchema.parse(request.query);
    const usage = await engine.usage.read(days);
    return reply
      .header('cache-control', 'no-store')
      .send({ days: usage, totals: totalUsage(usage) });
  });

  app.get('/api/admin/reports', adminRouteOptions, async (request, reply) => {
    const { limit, offset } = reportsQuerySchema.parse(request.query);
    if (!config.dataDir) {
      return reply.header('cache-control', 'no-store').send({ reports: [], total: 0 });
    }

    const reportDir = join(config.dataDir, 'reports');
    let files: string[];
    try {
      files = await readdir(reportDir);
    } catch {
      return reply.header('cache-control', 'no-store').send({ reports: [], total: 0 });
    }

    const reportTimestamp = (name: string): number => {
      const match = /^rep_(\d+)_/.exec(name);
      return match ? Number(match[1]) : 0;
    };
    const jsonFiles = files
      .filter((f) => f.endsWith('.json'))
      .sort((a, b) => reportTimestamp(b) - reportTimestamp(a) || b.localeCompare(a));
    const total = jsonFiles.length;
    const paginatedFiles = jsonFiles.slice(offset, offset + limit);

    const records = (
      await Promise.all(
        paginatedFiles.map(async (file) => {
          try {
            const content = await readFile(join(reportDir, file), 'utf-8');
            return JSON.parse(content) as Record<string, unknown>;
          } catch {
            return null;
          }
        }),
      )
    ).filter((r): r is Record<string, unknown> => r !== null);

    return reply.header('cache-control', 'no-store').send({ reports: records, total });
  });

  app.get('/api/admin/reports/:id', adminRouteOptions, async (request, reply) => {
    const parsedParams = reportParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.status(400).send(adminError('VALIDATION_ERROR', 'Invalid report ID.'));
    }

    const filePath = resolveReportFile(config.dataDir, parsedParams.data.id);
    if (!filePath) {
      return reply.status(404).send(adminError('NOT_FOUND', 'Report not found.'));
    }

    try {
      const content = await readFile(filePath, 'utf-8');
      return reply.header('cache-control', 'no-store').send(JSON.parse(content));
    } catch {
      return reply.status(404).send(adminError('NOT_FOUND', 'Report not found.'));
    }
  });

  app.delete('/api/admin/reports/:id', adminRouteOptions, async (request, reply) => {
    const parsedParams = reportParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.status(400).send(adminError('VALIDATION_ERROR', 'Invalid report ID.'));
    }

    const filePath = resolveReportFile(config.dataDir, parsedParams.data.id);
    if (!filePath) {
      return reply.status(404).send(adminError('NOT_FOUND', 'Report not found.'));
    }

    try {
      await rm(filePath);
      return reply
        .status(200)
        .header('cache-control', 'no-store')
        .send({ deleted: true, id: parsedParams.data.id });
    } catch {
      return reply.status(404).send(adminError('NOT_FOUND', 'Report not found.'));
    }
  });

  app.get('/api/admin/denylist', adminRouteOptions, async (_request, reply) => {
    return reply
      .header('cache-control', 'no-store')
      .send({ entries: engine.denylist.listBlocked() });
  });

  app.post('/api/admin/denylist', adminRouteOptions, async (request, reply) => {
    const parsedBody = denylistCreateSchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.status(400).send(adminError('VALIDATION_ERROR', 'Invalid denylist payload.'));
    }

    const { type, target, reason } = parsedBody.data;
    const entry =
      type === 'host'
        ? engine.denylist.blockHost(target, reason)
        : engine.denylist.blockUrl(target, reason);

    if (!entry) {
      return reply.status(400).send(adminError('VALIDATION_ERROR', 'Invalid denylist target.'));
    }

    return reply.status(201).header('cache-control', 'no-store').send(entry);
  });

  app.delete('/api/admin/denylist/:id', adminRouteOptions, async (request, reply) => {
    const parsedParams = denylistParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.status(400).send(adminError('VALIDATION_ERROR', 'Invalid denylist entry ID.'));
    }

    const { id } = parsedParams.data;
    const removed = engine.denylist.unblock(id);
    if (!removed) {
      return reply.status(404).send(adminError('NOT_FOUND', 'Denylist entry not found.'));
    }

    return reply.status(200).header('cache-control', 'no-store').send({ deleted: true, id });
  });
}
