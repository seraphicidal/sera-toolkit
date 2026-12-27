import type { ServiceInfo } from '@sera/contracts/types';
import { getApiOrigin } from './backend-proxy';

const SERVICE_INFO_TIMEOUT_MS = 3_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isProviderSummary(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || typeof value.label !== 'string') return false;
  if (!isStringArray(value.hosts)) return false;
  if (value.status !== 'ok' && value.status !== 'degraded' && value.status !== 'unavailable') {
    return false;
  }
  if (!isRecord(value.capabilities)) return false;
  if (
    value.capabilities.authRequiredFor !== undefined &&
    !isStringArray(value.capabilities.authRequiredFor)
  ) {
    return false;
  }
  return true;
}

function isNodeAvailability(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.enabled === 'boolean' &&
    isFiniteNumber(value.totalNodes) &&
    isFiniteNumber(value.healthyNodes) &&
    isFiniteNumber(value.residentialNodes) &&
    (value.primaryNodes === undefined || isFiniteNumber(value.primaryNodes)) &&
    (value.backupNodes === undefined || isFiniteNumber(value.backupNodes)) &&
    isStringArray(value.features) &&
    isStringArray(value.providers)
  );
}

export function isServiceInfo(value: unknown): value is ServiceInfo {
  if (!isRecord(value)) return false;
  if (typeof value.name !== 'string' || typeof value.version !== 'string') return false;
  if (!Array.isArray(value.providers) || !value.providers.every(isProviderSummary)) return false;
  if (!isRecord(value.limits)) return false;
  const { maxFilesizeBytes, maxDurationSeconds, maxItemsPerJob, retentionSeconds } = value.limits;
  if (
    !isFiniteNumber(maxFilesizeBytes) ||
    !isFiniteNumber(maxDurationSeconds) ||
    !isFiniteNumber(maxItemsPerJob) ||
    !isFiniteNumber(retentionSeconds)
  ) {
    return false;
  }
  if (value.nodeAvailability !== undefined && !isNodeAvailability(value.nodeAvailability)) {
    return false;
  }
  return true;
}

export async function loadServiceInfo(): Promise<ServiceInfo | undefined> {
  try {
    const response = await fetch(`${getApiOrigin()}/api/info`, {
      next: { revalidate: 60 },
      signal: AbortSignal.timeout(SERVICE_INFO_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return isServiceInfo(body) ? body : undefined;
  } catch {
    return undefined;
  }
}
