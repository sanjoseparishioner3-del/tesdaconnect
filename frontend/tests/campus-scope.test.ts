import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyCampusScope, createCampusScopedFetch, CAMPUS_SCOPE_HEADER } from '@/lib/campusScope';
import { useAuthStore } from '@/stores/authStore';
import type { UserProfile } from '@/types/auth';

const BASE = 'https://demo.supabase.co/rest/v1';
const MIF = '11111111-1111-1111-1111-111111111111';

function params(url: string) {
  return new URL(url).searchParams;
}

describe('System Administrator campus filter', () => {
  afterEach(() => useAuthStore.setState({ profile: null, activeInstitutionId: null }));

  it('leaves every request alone for All Campuses', () => {
    const url = `${BASE}/enrollment_applications?select=*`;
    expect(applyCampusScope(url, null)).toBe(url);
  });

  it('limits campus tables to the chosen campus', () => {
    const scoped = applyCampusScope(`${BASE}/enrollment_applications?select=id`, MIF);
    expect(params(scoped).get('institution_id')).toBe(`eq.${MIF}`);
    expect(params(applyCampusScope(`${BASE}/intake_periods?select=*`, MIF)).get('institution_id')).toBe(`eq.${MIF}`);
  });

  it('keeps a filter the page already set', () => {
    const url = `${BASE}/training_batches?institution_id=eq.other`;
    expect(params(applyCampusScope(url, MIF)).getAll('institution_id')).toEqual(['eq.other']);
  });

  it('shows records for every campus next to the chosen campus in shared tables', () => {
    const scoped = applyCampusScope(`${BASE}/announcements?select=*`, MIF);
    expect(params(scoped).get('or')).toBe(`(institution_id.eq.${MIF},institution_id.is.null)`);
  });

  it('limits account lists through campus membership, but not lookups by id', () => {
    const list = params(applyCampusScope(`${BASE}/profiles?select=id,email`, MIF));
    expect(list.get('select')).toBe('id,email,campus_scope:institution_user!inner(institution_id)');
    expect(list.get('campus_scope.institution_id')).toBe(`eq.${MIF}`);
    const lookup = `${BASE}/profiles?select=id&id=in.(a,b)`;
    expect(applyCampusScope(lookup, MIF)).toBe(lookup);
  });

  it('does not touch tables without a campus, functions or the campus list', () => {
    for (const path of ['institutions?select=*', 'rpc/get_intake_usage', 'institution_user?select=*']) {
      expect(applyCampusScope(`${BASE}/${path}`, MIF)).toBe(`${BASE}/${path}`);
    }
  });

  it('filters reads only for the System Administrator and never filters saves or opted-out reads', async () => {
    const base = vi.fn<typeof fetch>(() => Promise.resolve(new Response('[]')));
    const scopedFetch = createCampusScopedFetch(base);
    const url = `${BASE}/courses?select=*`;

    useAuthStore.setState({ profile: { role: 'registrar' } as UserProfile, activeInstitutionId: MIF });
    await scopedFetch(url);
    expect(base.mock.calls[0]![0]).toBe(url);

    useAuthStore.setState({ profile: { role: 'system_administrator' } as UserProfile, activeInstitutionId: MIF });
    await scopedFetch(url);
    expect(base.mock.calls[1]![0]).toContain(`institution_id=eq.${MIF}`);

    await scopedFetch(url, { method: 'POST' });
    expect(base.mock.calls[2]![0]).toBe(url);

    await scopedFetch(url, { headers: { [CAMPUS_SCOPE_HEADER]: 'off', apikey: 'k' } });
    expect(base.mock.calls[3]![0]).toBe(url);
    const sent = new Headers(base.mock.calls[3]![1]!.headers);
    expect(sent.has(CAMPUS_SCOPE_HEADER)).toBe(false);
    expect(sent.get('apikey')).toBe('k');
  });
});
