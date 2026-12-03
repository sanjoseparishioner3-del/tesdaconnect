import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Layers, Printer } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { isSupabaseConfigured } from '@/lib/env';
import { buildPrintableReportHtml, printReport } from '@/lib/reports/printReport';
import { getSupabaseClient } from '@/lib/supabase';
import { useAuthStore } from '@/stores/authStore';
import { useConnectivityStore } from '@/stores/connectivityStore';
import { groupTraineesByBatch, schoolYearsOf, type BatchTraineeRow } from './traineesByBatch';

/** Registrar and Institutional Administrator: every trainee, by school year, grouped Batch 1 to Batch 6. */
export function TraineesByBatchCard() {
  const profile = useAuthStore((s) => s.profile);
  const isOnline = useConnectivityStore((s) => s.isOnline);
  const [year, setYear] = React.useState('');

  const query = useQuery<BatchTraineeRow[]>({
    queryKey: ['trainees-by-batch', profile?.id],
    enabled: isSupabaseConfigured && isOnline && Boolean(profile?.id),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const { data, error } = await client
        .from('enrollment_applications')
        .select('id, learner_name, scholar_id, reference_no, training_batch_id, courses(name), training_batches(code, name, school_year, batch_number, capacity)')
        .eq('application_status', 'confirmed')
        .is('archived_at', null)
        .order('learner_name')
        .limit(1000)
        .returns<BatchTraineeRow[]>();
      if (error) throw new Error(error.message);
      return data ?? [];
    },
  });

  const rows = React.useMemo(() => query.data ?? [], [query.data]);
  const years = schoolYearsOf(rows);
  const activeYear = years.includes(year) ? year : years[0] ?? '';
  const groups = groupTraineesByBatch(rows, activeYear);
  const total = groups.reduce((sum, g) => sum + g.trainees.length, 0);

  function handlePrint() {
    const printable = groups.flatMap((g) =>
      g.trainees.map((t) => ({
        referenceNo: t.reference_no,
        scholarId: t.scholar_id,
        uliNumber: null,
        fullName: t.learner_name,
        courseName: t.course,
        status: g.label,
        completeness: 100,
        missingRequirements: g.code ?? '',
      })),
    );
    const ok = printReport(
      buildPrintableReportHtml(
        printable,
        {
          reportTitle: `Trainees by batch · School year ${activeYear || 'all'}`,
          institutionLabel: profile?.institutions?.[0]?.name ?? 'Institution',
          generatedBy: profile?.fullName ?? 'Staff',
          isOfflineSnapshot: false,
          lastSyncedAt: null,
        },
        `${groups.length} batch(es) · ${total} trainee(s)`,
      ),
    );
    if (!ok) toast.error('The print window was blocked. Allow pop-ups for this site and try again.');
  }

  return (
    <section aria-label="Trainees by batch" className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900">
            <Layers className="h-4 w-4 text-teal-700" /> Trainees by school year and batch
          </h2>
          <p className="text-xs text-slate-500">Each batch holds up to 25 trainees, up to 6 batches per course and school year.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="School year" value={activeYear} onChange={(e) => setYear(e.target.value)} className="h-9 rounded-lg border border-slate-300 bg-white px-3 text-sm">
            {years.length === 0 && <option value="">No school year yet</option>}
            {years.map((y) => (
              <option key={y} value={y}>
                {y === 'none' ? 'Not in a batch yet' : `SY ${y}`}
              </option>
            ))}
          </select>
          <Button type="button" size="sm" variant="outline" disabled={total === 0} onClick={handlePrint}>
            <Printer className="h-4 w-4" /> Print
          </Button>
        </div>
      </div>

      {!isOnline && <p className="text-sm text-slate-500">Connect to the internet to load this list.</p>}
      {query.isError && <p role="alert" className="text-sm text-red-700">{query.error.message}</p>}
      {isOnline && !query.isLoading && groups.length === 0 && <p className="text-sm text-slate-500">No confirmed trainees for this school year yet.</p>}

      <div className="grid gap-3 md:grid-cols-2">
        {groups.map((g) => (
          <details key={g.key} open className="rounded-xl border border-slate-200 p-3">
            <summary className="cursor-pointer text-sm font-semibold text-slate-900">
              {g.label}
              {g.code ? <span className="ml-2 font-mono text-[11px] text-slate-500">{g.code}</span> : null}
              <span className="ml-2 text-xs font-normal text-slate-600">
                {g.trainees.length}
                {g.capacity ? ` / ${g.capacity}` : ''} trainees
              </span>
            </summary>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-slate-800">
              {g.trainees.map((t) => (
                <li key={t.id}>
                  {t.learner_name} <span className="font-mono text-[11px] text-slate-500">{t.scholar_id ?? t.reference_no}</span>
                  <span className="block text-[11px] text-slate-500">{t.course}</span>
                </li>
              ))}
            </ol>
          </details>
        ))}
      </div>
    </section>
  );
}
