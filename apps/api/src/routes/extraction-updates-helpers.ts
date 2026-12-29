import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  httpUrlSchema,
  sha256Schema,
  youtubeExtraArgsSchema,
  youtubePlayerClientSchema,
  youtubeRemoteComponentSchema,
} from '@sera/contracts';
import {
  hostMatchesAny,
  isIpLiteral,
  isPublicAddress,
  seraError,
  type SeraEngine,
} from '@sera/engine';
import { z } from 'zod';

export const DEFAULT_ANDROID_REPO = 'seraphicidal/sera-toolkit';
export const DEFAULT_YTDLP_VERSION = '2026.10.26';
export const DEFAULT_YTDLP_REPO = 'yt-dlp/yt-dlp';
export const DEFAULT_YTDLP_CHECKSUM_ASSET = 'SHA2-256SUMS';
export const DEFAULT_YTDLP_ASSET = 'yt-dlp';
export const DEFAULT_INSTAGRAM_APP_ID = '936619743392459';
export const DEFAULT_INSTAGRAM_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
export const MANIFEST_FETCH_TIMEOUT_MS = 8_000;
export const ARTIFACT_FETCH_TIMEOUT_MS = 120_000;
export const MAX_YTDLP_BYTES = 64 * 1024 * 1024;
export const MAX_APK_BYTES = 256 * 1024 * 1024;
export const MAX_JSON_MANIFEST_BYTES = 2 * 1024 * 1024;

export const toolsManifestSchema = z.object({
  ytdlp: z.object({
    version: z.string().min(1),
    repo: z.string().min(1).default(DEFAULT_YTDLP_REPO),
    checksumAsset: z.string().min(1).default(DEFAULT_YTDLP_CHECKSUM_ASSET),
    assets: z.record(z.string(), z.string().min(1)),
  }),
});

export const androidNodeAppOverrideSchema = z.object({
  versionCode: z.number().int().positive(),
  versionName: z.string().min(1).max(64),
  sha256: sha256Schema,
  apkUrl: httpUrlSchema,
  proxyPath: z.string().min(1).max(256).optional(),
  releaseNotes: z.string().max(8000).optional(),
  minVersionCode: z.number().int().positive().optional(),
});

export const androidReleaseManifestAssetSchema = z.object({
  versionCode: z.number().int().positive(),
  versionName: z.string().min(1).max(64),
  sha256: sha256Schema,
  apkUrl: httpUrlSchema.optional(),
  assetName: z.string().min(1).max(128).optional(),
  releaseNotes: z.string().max(8000).optional(),
  minVersionCode: z.number().int().positive().optional(),
});

export const manifestOverrideSchema = z.object({
  ytdlp: z
    .object({
      version: z.string().min(1).max(64).optional(),
      assetName: z.string().min(1).max(128).optional(),
      sha256: sha256Schema.optional(),
      url: httpUrlSchema.optional(),
    })
    .optional(),
  androidNodeApp: androidNodeAppOverrideSchema.optional(),
  providerConfig: z
    .object({
      youtube: z
        .object({
          playerClients: z.array(youtubePlayerClientSchema).max(20).optional(),
          extraArgs: youtubeExtraArgsSchema.optional(),
          remoteComponents: z.array(youtubeRemoteComponentSchema).max(20).optional(),
          potProviderUrl: httpUrlSchema.optional(),
        })
        .optional(),
      instagram: z
        .object({
          webApiAppId: z.string().min(1).max(64).optional(),
          userAgent: z.string().min(1).max(512).optional(),
          cdnHosts: z.array(z.string().min(1).max(256)).min(1).max(50).optional(),
          strategyOrder: z
            .array(z.enum(['ytdlp', 'web-api', 'embed', 'oembed']))
            .min(1)
            .max(10)
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

const githubAssetSchema = z.object({
  name: z.string(),
  browser_download_url: httpUrlSchema,
});

export const githubReleaseSchema = z.object({
  tag_name: z.string().default(''),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
  body: z.string().nullable().optional(),
  assets: z.array(githubAssetSchema).default([]),
});

export const ytdlpQuerySchema = z.object({
  asset: z.string().min(1).max(128).optional(),
});

export type ToolsManifest = z.infer<typeof toolsManifestSchema>;
export type ManifestOverride = z.infer<typeof manifestOverrideSchema>;

export function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

export async function* iterateReadableStream(
  body: ReadableStream<Uint8Array>,
): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

export function locateToolsManifestPath(): string {
  const override = process.env.SERA_TOOLS_MANIFEST_PATH?.trim();
  if (override) return override;

  let dir = import.meta.dirname;
  for (let i = 0; i < 6; i += 1) {
    const candidate = join(dir, 'scripts', 'tools.manifest.json');
    if (existsSync(candidate)) return candidate;
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(process.cwd(), 'scripts', 'tools.manifest.json');
}

export async function fileSignature(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return 'missing';
  }
}

export function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

export function parseChecksums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line);
    if (match?.[1] && match[2]) {
      map.set(match[2], match[1].toLowerCase());
    }
  }
  return map;
}

export function parseTtlMs(raw: string | undefined): number {
  if (!raw) return DEFAULT_CACHE_TTL_MS;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : DEFAULT_CACHE_TTL_MS;
}

export function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback;
  const trimmed = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(trimmed)) return true;
  if (['0', 'false', 'no', 'off'].includes(trimmed)) return false;
  return fallback;
}

export function parseCsvEnv(raw: string | undefined, fallback: readonly string[]): string[] {
  if (!raw?.trim()) return [...fallback];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function parseExtraArgs(raw: string | undefined): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    const parsedJson = safeJsonParse(trimmed);
    const parsed = z.array(z.string().min(1)).safeParse(parsedJson);
    if (parsed.success) return parsed.data;
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

export function isPubliclyReachableUrl(raw: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host) return false;
    if (isIpLiteral(host)) {
      const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
      return isPublicAddress(bare);
    }
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      !host.includes('.')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isAllowedRemoteUrl(
  url: URL,
  config: SeraEngine['config'],
  githubApiBase: string,
  githubDownloadBase: string,
): boolean {
  if (hostMatchesAny(url.hostname, config.blockedHosts)) return false;
  const allowedTestOrigin =
    url.origin === new URL(githubApiBase).origin ||
    url.origin === new URL(githubDownloadBase).origin;
  if (url.protocol !== 'https:' && !config.allowPrivateAddresses && !allowedTestOrigin) {
    return false;
  }
  return true;
}

export function assertSafeRemoteUrl(
  url: URL,
  config: SeraEngine['config'],
  githubApiBase: string,
  githubDownloadBase: string,
): void {
  if (!isAllowedRemoteUrl(url, config, githubApiBase, githubDownloadBase)) {
    throw seraError('BLOCKED_ADDRESS', { detail: `updates: blocked upstream ${url.hostname}` });
  }
}

export function sanitizeCacheSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'artifact';
}

export function safeFilenameFromUrl(rawUrl: string, fallback: string): string {
  try {
    const pathname = new URL(rawUrl).pathname;
    const segment = pathname.split('/').filter(Boolean).pop();
    if (segment && /^[A-Za-z0-9._-]+$/.test(segment)) {
      return segment.slice(0, 128);
    }
  } catch {
    return sanitizeCacheSegment(fallback);
  }
  return sanitizeCacheSegment(fallback);
}

export async function verifyCachedFile(
  path: string,
  expectedSha256: string,
  kind: 'ytdlp' | 'apk',
): Promise<number | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) return undefined;
    const hash = createHash('sha256');
    let head: Buffer | undefined;
    for await (const rawChunk of createReadStream(path)) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      head ??= chunk.subarray(0, 4);
      hash.update(chunk);
    }
    const actual = hash.digest('hex').toLowerCase();
    if (actual !== expectedSha256) return undefined;
    if (kind === 'apk' && !hasZipMagicBuffer(head)) return undefined;
    return info.size;
  } catch {
    return undefined;
  }
}

function hasZipMagicBuffer(buf: Buffer | undefined): boolean {
  return Boolean(
    buf &&
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04,
  );
}

export async function hasZipMagicFile(path: string): Promise<boolean> {
  try {
    const handle = await open(path, 'r');
    try {
      const buf = Buffer.alloc(4);
      const { bytesRead } = await handle.read(buf, 0, 4, 0);
      return bytesRead === 4 && hasZipMagicBuffer(buf);
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}
