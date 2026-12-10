import { useAuthStore } from '@/stores/authStore';

/**
 * Campus switcher for the System Administrator: when a campus (MIF or BST) is chosen in the
 * header, every list read from the database is limited to that campus. "All Campuses" shows
 * everything. Other roles are already limited to their campus by the database.
 *
 * Only reads (GET/HEAD) are changed; saving data is never filtered.
 * A query can opt out with `.setHeader(CAMPUS_SCOPE_HEADER, 'off')`, for example a picker that
 * must list accounts from every campus.
 */
export const CAMPUS_SCOPE_HEADER = 'x-campus-scope';

/** Tables whose rows always belong to one campus. */
const CAMPUS_TABLES = new Set([
  'enrollment_applications',
  'training_batches',
  'courses',
  'intake_periods',
  'scholarship_packages',
  'operational_documents',
  'outgoing_document_logs',
  'enrollment_batch_forwardings',
]);

/** Tables where a row without a campus applies to every campus (shown in both). */
const SHARED_TABLES = new Set(['announcements', 'security_audit_logs']);

export function scopedCampusId(): string | null {
  const { profile, activeInstitutionId } = useAuthStore.getState();
  if (profile?.role !== 'system_administrator') return null;
  return activeInstitutionId || null;
}

/** Returns the request URL limited to the campus, or the same URL when nothing applies. */
export function applyCampusScope(rawUrl: string, campusId: string | null): string {
  if (!campusId) return rawUrl;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  const match = url.pathname.match(/\/rest\/v1\/([a-z_]+)$/);
  if (!match) return rawUrl;
  const table = match[1]!;
  const params = url.searchParams;

  if (CAMPUS_TABLES.has(table)) {
    if (!params.has('institution_id')) params.append('institution_id', `eq.${campusId}`);
  } else if (SHARED_TABLES.has(table)) {
    if (params.has('institution_id') || params.has('or') || params.has('and')) return rawUrl;
    params.append('or', `(institution_id.eq.${campusId},institution_id.is.null)`);
  } else if (table === 'profiles') {
    // Account lists only: a lookup of specific accounts by id is left alone.
    if ([...params.keys()].some((k) => k === 'id' || k.startsWith('id.'))) return rawUrl;
    const select = params.get('select') ?? '*';
    if (select.includes('campus_scope:')) return rawUrl;
    params.set('select', `${select},campus_scope:institution_user!inner(institution_id)`);
    params.append('campus_scope.institution_id', `eq.${campusId}`);
  } else {
    return rawUrl;
  }
  return url.toString();
}

function headerValue(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  if (Array.isArray(headers)) return headers.find(([k]) => k.toLowerCase() === name)?.[1] ?? null;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] ?? null : null;
}

function withoutHeader(headers: HeadersInit | undefined, name: string): HeadersInit | undefined {
  if (!headers) return headers;
  const copy = new Headers(headers);
  copy.delete(name);
  return copy;
}

/** fetch wrapper used by the Supabase client. */
export function createCampusScopedFetch(baseFetch: typeof fetch = (...args) => fetch(...args)): typeof fetch {
  return (input, init = {}) => {
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const optOut = headerValue(init.headers, CAMPUS_SCOPE_HEADER) === 'off';
    const nextInit = headerValue(init.headers, CAMPUS_SCOPE_HEADER) === null
      ? init
      : { ...init, headers: withoutHeader(init.headers, CAMPUS_SCOPE_HEADER) };
    if (optOut || (method !== 'GET' && method !== 'HEAD') || input instanceof Request) {
      return baseFetch(input, nextInit);
    }
    const rawUrl = typeof input === 'string' ? input : input.href;
    return baseFetch(applyCampusScope(rawUrl, scopedCampusId()), nextInit);
  };
}
