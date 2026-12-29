import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { TaskActivityEntry, TaskActivityStatus } from '@sera/contracts/types';
import type { Logger } from '../logging.js';
import { cleanClientIp, normalizeCountryCode } from './geoip.js';

export const DEFAULT_ACTIVITY_MAX_ENTRIES = 200;
const ACTIVITY_TTL_SECONDS = 30 * 24 * 60 * 60;
const TERMINAL_STATUSES = new Set<TaskActivityStatus>(['succeeded', 'failed', 'cancelled']);

export type TaskActivityPatch = Partial<Omit<TaskActivityEntry, 'id' | 'createdAt'>>;

export interface TaskActivityStore {
  record(entry: TaskActivityEntry): Promise<void>;
  patch(id: string, patch: TaskActivityPatch): Promise<void>;
  list(limit?: number): Promise<TaskActivityEntry[]>;
  clear(): Promise<void>;
  close(): Promise<void>;
}

function cleanOptionalText(value: string | undefined, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/[\r\n\t]+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

export function sanitizeActivityEntry(entry: TaskActivityEntry): TaskActivityEntry {
  const id = cleanOptionalText(entry.id, 64) ?? 'unknown';
  const kind = entry.kind === 'job' ? 'job' : 'resolve';
  const status: TaskActivityStatus =
    entry.status === 'succeeded' ||
    entry.status === 'failed' ||
    entry.status === 'cancelled' ||
    entry.status === 'running'
      ? entry.status
      : 'running';
  const provider = cleanOptionalText(entry.provider, 64) ?? 'other';
  const targetHost = cleanOptionalText(entry.targetHost, 255);
  const url = cleanOptionalText(entry.url, 2048);
  const ip = cleanClientIp(entry.ip) || 'unknown';
  const place = cleanOptionalText(entry.place, 160);
  const countryCode = normalizeCountryCode(entry.countryCode);
  const handledBy = cleanOptionalText(entry.handledBy, 64);
  const errorCode = cleanOptionalText(entry.errorCode, 64);
  const errorMessage = cleanOptionalText(entry.errorMessage, 500);
  const durationMs =
    typeof entry.durationMs === 'number' &&
    Number.isFinite(entry.durationMs) &&
    entry.durationMs >= 0
      ? Math.round(entry.durationMs)
      : undefined;
  const createdAt =
    typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) && entry.createdAt >= 0
      ? Math.round(entry.createdAt)
      : Date.now();
  const updatedAt =
    typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0
      ? Math.round(entry.updatedAt)
      : createdAt;

  return {
    id,
    kind,
    status,
    provider,
    ...(targetHost ? { targetHost } : {}),
    ...(url ? { url } : {}),
    ip,
    ...(place ? { place } : {}),
    ...(countryCode ? { countryCode } : {}),
    ...(handledBy ? { handledBy } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    createdAt,
    updatedAt,
  };
}

export function mergeActivityPatch(
  existing: TaskActivityEntry,
  patch: TaskActivityPatch,
): TaskActivityEntry {
  const nextStatus =
    patch.status && !(TERMINAL_STATUSES.has(existing.status) && patch.status === 'running')
      ? patch.status
      : existing.status;

  const merged: TaskActivityEntry = {
    ...existing,
    ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
    status: nextStatus,
    ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
    ...(patch.targetHost !== undefined ? { targetHost: patch.targetHost } : {}),
    ...(patch.url !== undefined ? { url: patch.url } : {}),
    ...(patch.ip !== undefined ? { ip: patch.ip } : {}),
    ...(patch.place !== undefined ? { place: patch.place } : {}),
    ...(patch.countryCode !== undefined ? { countryCode: patch.countryCode } : {}),
    ...(patch.handledBy !== undefined ? { handledBy: patch.handledBy } : {}),
    ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
    ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
    ...(patch.durationMs !== undefined ? { durationMs: patch.durationMs } : {}),
    updatedAt: Math.max(existing.updatedAt, patch.updatedAt ?? Date.now()),
  };
  return sanitizeActivityEntry(merged);
}

function sanitizeActivityPatch(patch: TaskActivityPatch): TaskActivityPatch {
  const kind = patch.kind === 'job' || patch.kind === 'resolve' ? patch.kind : undefined;
  const status: TaskActivityStatus | undefined =
    patch.status === 'succeeded' ||
    patch.status === 'failed' ||
    patch.status === 'cancelled' ||
    patch.status === 'running'
      ? patch.status
      : undefined;
  const provider = cleanOptionalText(patch.provider, 64);
  const targetHost = cleanOptionalText(patch.targetHost, 255);
  const url = cleanOptionalText(patch.url, 2048);
  const ip = patch.ip !== undefined ? cleanClientIp(patch.ip) || undefined : undefined;
  const place = cleanOptionalText(patch.place, 160);
  const countryCode = normalizeCountryCode(patch.countryCode);
  const handledBy = cleanOptionalText(patch.handledBy, 64);
  const errorCode = cleanOptionalText(patch.errorCode, 64);
  const errorMessage = cleanOptionalText(patch.errorMessage, 500);
  const durationMs =
    typeof patch.durationMs === 'number' &&
    Number.isFinite(patch.durationMs) &&
    patch.durationMs >= 0
      ? Math.round(patch.durationMs)
      : undefined;
  const updatedAt =
    typeof patch.updatedAt === 'number' && Number.isFinite(patch.updatedAt) && patch.updatedAt >= 0
      ? Math.round(patch.updatedAt)
      : undefined;

  return {
    ...(kind ? { kind } : {}),
    ...(status ? { status } : {}),
    ...(provider ? { provider } : {}),
    ...(targetHost ? { targetHost } : {}),
    ...(url ? { url } : {}),
    ...(ip ? { ip } : {}),
    ...(place ? { place } : {}),
    ...(countryCode ? { countryCode } : {}),
    ...(handledBy ? { handledBy } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export interface MemoryTaskActivityOptions {
  readonly maxEntries?: number;
  readonly filePath?: string;
  readonly logger?: Logger;
}

export class MemoryTaskActivityStore implements TaskActivityStore {
  private readonly maxEntries: number;
  private readonly filePath: string | undefined;
  private readonly logger: Logger | undefined;
  private readonly entries = new Map<string, TaskActivityEntry>();
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private persistInFlight: Promise<void> | undefined;
  private dirty = false;

  constructor(options: MemoryTaskActivityOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_ACTIVITY_MAX_ENTRIES);
    this.filePath = options.filePath;
    this.logger = options.logger;
  }

  async load(): Promise<void> {
    if (!this.filePath) return;
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      this.entries.clear();
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const entry = sanitizeActivityEntry(item as TaskActivityEntry);
        this.entries.set(entry.id, entry);
      }
      this.trim();
    } catch (error) {
      this.logger?.debug({ err: error }, 'could not load persisted task activity');
    }
  }

  async record(entry: TaskActivityEntry): Promise<void> {
    const clean = sanitizeActivityEntry(entry);
    const existing = this.entries.get(clean.id);
    this.entries.set(clean.id, existing ? mergeActivityPatch(existing, clean) : clean);
    this.trim();
    this.schedulePersist();
  }

  async patch(id: string, patch: TaskActivityPatch): Promise<void> {
    const existing = this.entries.get(id);
    if (!existing) return;
    this.entries.set(id, mergeActivityPatch(existing, patch));
    this.schedulePersist();
  }

  async list(limit = this.maxEntries): Promise<TaskActivityEntry[]> {
    const safeLimit = Math.max(1, Math.min(this.maxEntries, Math.floor(limit)));
    return [...this.entries.values()]
      .sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)
      .slice(0, safeLimit);
  }

  async clear(): Promise<void> {
    this.entries.clear();
    this.schedulePersist();
  }

  async close(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (this.dirty) {
      await this.flushToDisk();
    } else if (this.persistInFlight) {
      await this.persistInFlight.catch(() => undefined);
    }
  }

  private trim(): void {
    if (this.entries.size <= this.maxEntries) return;
    const ordered = [...this.entries.values()].sort(
      (a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt,
    );
    this.entries.clear();
    for (const entry of ordered.slice(0, this.maxEntries)) {
      this.entries.set(entry.id, entry);
    }
  }

  private schedulePersist(): void {
    if (!this.filePath) return;
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flushToDisk();
    }, 250);
    this.persistTimer.unref();
  }

  private async flushToDisk(): Promise<void> {
    if (!this.filePath) return;
    const targetPath = this.filePath;
    const run = async () => {
      while (this.dirty) {
        this.dirty = false;
        try {
          const snapshot = await this.list(this.maxEntries);
          await mkdir(dirname(targetPath), { recursive: true });
          const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
          await writeFile(tempPath, JSON.stringify(snapshot), 'utf8');
          await rename(tempPath, targetPath);
        } catch (error) {
          this.logger?.warn({ err: error }, 'could not persist task activity');
        }
      }
    };
    this.persistInFlight = (this.persistInFlight ?? Promise.resolve()).then(run);
    await this.persistInFlight;
  }
}

export interface ActivityRedis {
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
  hmget(key: string, ...fields: string[]): Promise<(string | null)[]>;
  zrevrange(key: string, start: number, stop: number): Promise<string[]>;
  del(...keys: string[]): Promise<number>;
  quit(): Promise<unknown>;
  hset?(key: string, field: string, value: string): Promise<number>;
  hget?(key: string, field: string): Promise<string | null>;
  hdel?(key: string, ...fields: string[]): Promise<number>;
  zadd?(key: string, score: number, member: string): Promise<number>;
  zcard?(key: string): Promise<number>;
  zrange?(key: string, start: number, stop: number): Promise<string[]>;
  zrem?(key: string, ...members: string[]): Promise<number>;
  expire?(key: string, seconds: number): Promise<number>;
}

const REDIS_ENTRIES_KEY = 'sera:activity:entries';
const REDIS_ORDER_KEY = 'sera:activity:order';

const RECORD_ACTIVITY_LUA = `
local id = ARGV[1]
local incoming = cjson.decode(ARGV[2])
local ttl = tonumber(ARGV[3])
local maxEntries = tonumber(ARGV[4])
local existingRaw = redis.call('hget', KEYS[1], id)
local merged = incoming
if existingRaw then
  local ok, existing = pcall(cjson.decode, existingRaw)
  if ok and type(existing) == 'table' and next(existing) ~= nil and existing.id ~= nil then
    local existingTerminal = (existing.status == 'succeeded' or existing.status == 'failed' or existing.status == 'cancelled')
    local nextStatus = existing.status
    if incoming.status ~= nil and incoming.status ~= cjson.null and not (existingTerminal and incoming.status == 'running') then
      nextStatus = incoming.status
    end
    local existingUpdated = tonumber(existing.updatedAt) or 0
    local incomingUpdated = tonumber(incoming.updatedAt) or 0
    local createdAt = tonumber(existing.createdAt) or tonumber(incoming.createdAt) or incomingUpdated
    for k, v in pairs(incoming) do
      if k ~= 'id' and k ~= 'createdAt' and k ~= 'status' and k ~= 'updatedAt' and v ~= nil and v ~= cjson.null then
        existing[k] = v
      end
    end
    existing.id = id
    existing.createdAt = createdAt
    existing.status = nextStatus
    if incomingUpdated > existingUpdated then
      existing.updatedAt = incomingUpdated
    else
      existing.updatedAt = existingUpdated
    end
    merged = existing
  end
end
local score = tonumber(merged.createdAt) or 0
local encoded = cjson.encode(merged)
redis.call('hset', KEYS[1], id, encoded)
redis.call('zadd', KEYS[2], score, id)
redis.call('expire', KEYS[1], ttl)
redis.call('expire', KEYS[2], ttl)
local count = tonumber(redis.call('zcard', KEYS[2])) or 0
if count > maxEntries then
  local overflow = count - maxEntries
  local staleIds = redis.call('zrange', KEYS[2], 0, overflow - 1)
  if #staleIds > 0 then
    for i = 1, #staleIds, 100 do
      local chunk = {}
      local last = math.min(i + 99, #staleIds)
      for j = i, last do
        chunk[#chunk + 1] = staleIds[j]
      end
      redis.call('zrem', KEYS[2], unpack(chunk))
      redis.call('hdel', KEYS[1], unpack(chunk))
    end
  end
end
return encoded
`;

const PATCH_ACTIVITY_LUA = `
local id = ARGV[1]
local existingRaw = redis.call('hget', KEYS[1], id)
if not existingRaw then return nil end
local ok, existing = pcall(cjson.decode, existingRaw)
if not ok or type(existing) ~= 'table' or next(existing) == nil or existing.id == nil then return nil end
local patchOk, patch = pcall(cjson.decode, ARGV[2])
if not patchOk or type(patch) ~= 'table' then return nil end
local existingTerminal = (existing.status == 'succeeded' or existing.status == 'failed' or existing.status == 'cancelled')
if patch.status ~= nil and patch.status ~= cjson.null and not (existingTerminal and patch.status == 'running') then
  existing.status = patch.status
end
for k, v in pairs(patch) do
  if k ~= 'id' and k ~= 'createdAt' and k ~= 'status' and k ~= 'updatedAt' and v ~= nil and v ~= cjson.null then
    existing[k] = v
  end
end
local existingUpdated = tonumber(existing.updatedAt) or 0
local patchUpdated = tonumber(ARGV[4]) or 0
if patchUpdated > existingUpdated then
  existing.updatedAt = patchUpdated
else
  existing.updatedAt = existingUpdated
end
local ttl = tonumber(ARGV[3])
local encoded = cjson.encode(existing)
redis.call('hset', KEYS[1], id, encoded)
redis.call('expire', KEYS[1], ttl)
redis.call('expire', KEYS[2], ttl)
return encoded
`;

export class RedisTaskActivityStore implements TaskActivityStore {
  private readonly maxEntries: number;

  constructor(
    private readonly redis: ActivityRedis,
    private readonly logger: Logger,
    maxEntries = DEFAULT_ACTIVITY_MAX_ENTRIES,
  ) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  async record(entry: TaskActivityEntry): Promise<void> {
    const clean = sanitizeActivityEntry(entry);
    try {
      await this.redis.eval(
        RECORD_ACTIVITY_LUA,
        2,
        REDIS_ENTRIES_KEY,
        REDIS_ORDER_KEY,
        clean.id,
        JSON.stringify(clean),
        ACTIVITY_TTL_SECONDS,
        this.maxEntries,
      );
    } catch (error) {
      this.logger.warn({ err: error }, 'could not record task activity in redis');
    }
  }

  async patch(id: string, patch: TaskActivityPatch): Promise<void> {
    const cleanPatch = sanitizeActivityPatch(patch);
    const updatedAt = cleanPatch.updatedAt ?? Date.now();
    try {
      await this.redis.eval(
        PATCH_ACTIVITY_LUA,
        2,
        REDIS_ENTRIES_KEY,
        REDIS_ORDER_KEY,
        id,
        JSON.stringify(cleanPatch),
        ACTIVITY_TTL_SECONDS,
        updatedAt,
      );
    } catch (error) {
      this.logger.warn({ err: error }, 'could not patch task activity in redis');
    }
  }

  async list(limit = this.maxEntries): Promise<TaskActivityEntry[]> {
    const safeLimit = Math.max(1, Math.min(this.maxEntries, Math.floor(limit)));
    try {
      const ids = await this.redis.zrevrange(REDIS_ORDER_KEY, 0, safeLimit - 1);
      if (!ids.length) return [];
      const rawValues = await this.redis.hmget(REDIS_ENTRIES_KEY, ...ids);
      const result: TaskActivityEntry[] = [];
      for (const raw of rawValues) {
        if (!raw) continue;
        const parsed = parseStoredEntry(raw);
        if (parsed) result.push(parsed);
      }
      return result.sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt);
    } catch (error) {
      this.logger.warn({ err: error }, 'could not read task activity from redis');
      return [];
    }
  }

  async clear(): Promise<void> {
    try {
      await this.redis.del(REDIS_ENTRIES_KEY, REDIS_ORDER_KEY);
    } catch (error) {
      this.logger.warn({ err: error }, 'could not clear task activity in redis');
    }
  }

  async close(): Promise<void> {
    await this.redis.quit().catch(() => undefined);
  }
}

function parseStoredEntry(raw: string): TaskActivityEntry | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return undefined;
    return sanitizeActivityEntry(parsed as TaskActivityEntry);
  } catch {
    return undefined;
  }
}
