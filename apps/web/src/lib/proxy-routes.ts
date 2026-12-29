export type SafeApiPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly status: 404 | 405; readonly allow?: readonly string[] };

function decodePercentHex(value: string): string {
  return value.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function isUnsafeSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return true;
  if (/[/\\\u0000-\u001f\u007f]/.test(segment)) return true;
  const decoded = decodePercentHex(segment);
  if (decoded === '.' || decoded === '..' || /[/\\\u0000-\u001f\u007f]/.test(decoded)) {
    return true;
  }
  return false;
}

interface RouteSpec {
  readonly pattern: readonly string[];
  readonly methods: readonly string[];
}

const ALLOWED_API_ROUTES: readonly RouteSpec[] = [
  { pattern: ['info'], methods: ['GET', 'HEAD'] },
  { pattern: ['media', 'info'], methods: ['POST'] },
  { pattern: ['media', 'import'], methods: ['POST'] },
  { pattern: ['media', 'thumbnail', '*'], methods: ['GET', 'HEAD'] },
  { pattern: ['media', 'stream', '*'], methods: ['GET', 'HEAD'] },
  { pattern: ['thumb', '*'], methods: ['GET', 'HEAD'] },
  { pattern: ['jobs'], methods: ['POST'] },
  { pattern: ['jobs', '*'], methods: ['GET', 'HEAD', 'DELETE'] },
  { pattern: ['jobs', '*', 'events'], methods: ['GET'] },
  { pattern: ['jobs', '*', 'download'], methods: ['GET', 'HEAD'] },
  { pattern: ['jobs', '*', 'files', '*'], methods: ['GET', 'HEAD'] },
  { pattern: ['legal', 'report'], methods: ['POST'] },
];

function allowedMethodsForApiRoute(segments: readonly string[]): readonly string[] | undefined {
  for (const route of ALLOWED_API_ROUTES) {
    if (route.pattern.length !== segments.length) continue;
    let matched = true;
    for (let i = 0; i < route.pattern.length; i += 1) {
      const expected = route.pattern[i];
      if (expected === '*') {
        if (!segments[i]) {
          matched = false;
          break;
        }
      } else if (segments[i] !== expected) {
        matched = false;
        break;
      }
    }
    if (matched) return route.methods;
  }
  return undefined;
}

export function resolveSafeApiPath(segments: readonly string[], method: string): SafeApiPathResult {
  if (!segments.length || segments.some(isUnsafeSegment)) {
    return { ok: false, status: 404 };
  }
  const allowed = allowedMethodsForApiRoute(segments);
  if (!allowed) {
    return { ok: false, status: 404 };
  }
  const upperMethod = method.toUpperCase();
  if (!allowed.includes(upperMethod)) {
    return { ok: false, status: 405, allow: allowed };
  }
  const encoded = segments.map((segment) => encodeURIComponent(segment)).join('/');
  const path = `/api/${encoded}`;
  const normalized = new URL(path, 'http://sera.internal').pathname;
  if (normalized !== path || !normalized.startsWith('/api/')) {
    return { ok: false, status: 404 };
  }
  return { ok: true, path };
}
