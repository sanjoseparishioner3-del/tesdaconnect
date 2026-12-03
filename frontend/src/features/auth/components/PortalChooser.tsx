import React from 'react';
import { ArrowLeft, Building2, ChevronRight, UserRound } from 'lucide-react';
import { isSupabaseConfigured } from '@/lib/env';
import { getSupabaseClient } from '@/lib/supabase';
import { cn } from '@/lib/utils';
import { FALLBACK_INSTITUTIONS, LOGIN_ROLES, type LoginRoleKey, type PublicInstitution } from '@/features/auth/loginPortal';

/** Step 1: pick the institution. Step 2: pick the role. The sign-in form comes after. */
export function PortalChooser({
  campus,
  onPickCampus,
  onPickRole,
}: {
  campus: string | null;
  onPickCampus: (code: string | null) => void;
  onPickRole: (role: LoginRoleKey) => void;
}) {
  const [institutions, setInstitutions] = React.useState<PublicInstitution[]>(FALLBACK_INSTITUTIONS);

  React.useEffect(() => {
    let active = true;
    const client = getSupabaseClient();
    if (!isSupabaseConfigured || !client) return undefined;
    void client.rpc('get_public_institutions').then((result: { data: unknown; error: unknown }) => {
      if (!active || result.error || !Array.isArray(result.data) || result.data.length === 0) return;
      setInstitutions(result.data as PublicInstitution[]);
    });
    return () => {
      active = false;
    };
  }, []);

  const chosen = institutions.find((i) => i.code === campus);

  if (!campus) {
    return (
      <section aria-label="Choose your institution" className="space-y-3">
        <p className="text-sm font-semibold text-slate-800">1. Choose your institution</p>
        <ul className="space-y-2">
          {institutions.map((inst) => (
            <li key={inst.code}>
              <button
                type="button"
                onClick={() => onPickCampus(inst.code)}
                className="flex min-h-16 w-full items-center gap-3 rounded-2xl border border-slate-200 bg-white p-3.5 text-left transition hover:border-emerald-400 hover:bg-emerald-50/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
              >
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700">
                  <Building2 className="h-5 w-5" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-bold text-slate-900">{inst.name}</span>
                  <span className="block text-xs text-slate-500">
                    {inst.code}
                    {inst.operating_status === 'upcoming' ? ' · Opening next year' : ' · Now enrolling'}
                  </span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      </section>
    );
  }

  return (
    <section aria-label="Choose your role" className="space-y-3">
      <button type="button" onClick={() => onPickCampus(null)} className="flex items-center gap-1.5 text-xs font-semibold text-[#047857] hover:underline">
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> {chosen?.name ?? campus} · change institution
      </button>
      <p className="text-sm font-semibold text-slate-800">2. Who are you?</p>
      <ul className="grid gap-2 sm:grid-cols-2">
        {LOGIN_ROLES.map((role) => (
          <li key={role.key}>
            <button
              type="button"
              onClick={() => onPickRole(role.key)}
              className={cn(
                'flex h-full min-h-16 w-full items-start gap-2.5 rounded-2xl border bg-white p-3 text-left transition hover:border-emerald-400 hover:bg-emerald-50/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600',
                role.key === 'trainee' ? 'border-emerald-300' : 'border-slate-200',
              )}
            >
              <UserRound className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
              <span>
                <span className="block text-sm font-bold text-slate-900">{role.label}</span>
                <span className="block text-[11px] leading-snug text-slate-500">{role.hint}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
