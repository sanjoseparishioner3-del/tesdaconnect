import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Archive,
  ClipboardCheck,
  Download,
  Eye,
  Search,
  Send,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Pagination, usePagination } from '@/components/ui/pagination';
import { AppDialog } from '@/components/ui/dialog';
import { parseConfirmError } from '@/features/batches/batchRules';
import { QuotaStatusPanel } from '@/features/records/QuotaStatusPanel';
import { isConfirmBlocked } from '@/features/records/quotaStatus';
import { useCampusQuotas } from '@/features/records/useCampusQuotas';
import { TraineesByBatchCard } from '@/features/records/TraineesByBatchCard';
import { StudentDossierDrawer, type FullTraineeRecordRow } from '@/features/records/StudentDossierDrawer';
import { isSupabaseConfigured } from '@/lib/env';
import { downloadMis0301Pdf } from '@/lib/forms/generateMis0301Pdf';
import { createEmptyMis0301Values } from '@/lib/forms/mis0301Schema';
import { getDocumentLabel } from '@/lib/documents/requiredDocuments';
import { canConfirmEnrollment, type PriorityItem } from '@/lib/documents/priorityDocuments';
import { getSupabaseClient } from '@/lib/supabase';
import { formatShortDateTime, sanitizeCsvCell } from '@/lib/utils';
import { offlineDb, safeDexieWrite } from '@/lib/db/dexie';
import { useAuthStore } from '@/stores/authStore';
import { useConnectivityStore } from '@/stores/connectivityStore';

const reviewStatuses = ['submitted', 'verified'];
// Confirmed is the database status for an enrolled trainee.
const traineeStatuses = ['confirmed'];

interface EnrollmentRow extends FullTraineeRecordRow {
  version: number;
}

interface Readiness {
  application_id: string;
  score: number;
  requirements: Array<{ key: string; status: string; missing_fields?: string[] }>;
}

interface Priority {
  application_id: string;
  ready: boolean;
  items: PriorityItem[];
}

/** The 4 documents needed to enroll. Returns null when the database rule is not installed yet. */
async function fetchPriority(ids: string[]): Promise<Priority[] | null> {
  const client = getSupabaseClient();
  if (!client || ids.length === 0) return [];
  const result = await client.rpc('get_enrollment_priority', { p_application_ids: ids });
  if (result.error) return null;
  return (result.data ?? []) as Priority[];
}

export function EnrollmentReviewPage() {
  const profile = useAuthStore((s) => s.profile);
  const isOnline = useConnectivityStore((s) => s.isOnline);
  const queryClient = useQueryClient();
  const [selected, setSelected] = React.useState<EnrollmentRow | null>(null);
  const [returnReason, setReturnReason] = React.useState('');
  const [returning, setReturning] = React.useState(false);
  const [batchPrompt, setBatchPrompt] = React.useState<string | null>(null);
  const { statuses: quotaStatuses, refetch: refetchQuotas } = useCampusQuotas();
  const campusNames = Object.fromEntries((profile?.institutions ?? []).map((i) => [i.institutionId, `${i.name} (${i.code})`]));
  const canReview =
    profile?.role === 'registrar' ||
    profile?.role === 'institutional_administrator' ||
    profile?.role === 'system_administrator';

  const queue = useQuery({
    queryKey: ['enrollment-review', profile?.id],
    enabled: isSupabaseConfigured && isOnline && Boolean(profile),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return { rows: [], checks: [], priorities: [] as Priority[] };
      const { data, error } = await client
        .from('enrollment_applications')
        .select('id, reference_no, learner_user_id, learner_name, email, application_status, record_completeness, scholar_id, institution_id, course_id, archived_at, forwarding_id, version, courses(name, code), institutions(name, code)')
        .is('archived_at', null)
        .in('application_status', reviewStatuses)
        .order('created_at', { ascending: false })
        .limit(100)
        .returns<EnrollmentRow[]>();
      if (error) throw new Error(error.message);
      const rows = data ?? [];
      if (!canReview || rows.length === 0) return { rows, checks: [], priorities: [] as Priority[] };
      const checks = await client.rpc('get_enrollment_readiness', { p_application_ids: rows.map((row) => row.id) });
      if (checks.error) throw new Error(checks.error.message);
      const priorities = (await fetchPriority(rows.map((row) => row.id))) ?? [];
      return { rows, checks: (checks.data ?? []) as Readiness[], priorities };
    },
  });

  const courseNames = useQuery({
    queryKey: ['course-names-for-quota'],
    enabled: isOnline && quotaStatuses.some((q) => q.courses.length > 0),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return {};
      const { data, error } = await client.from('courses').select('id, name').returns<Array<{ id: string; name: string }>>();
      if (error) throw new Error(error.message);
      return Object.fromEntries((data ?? []).map((course) => [course.id, course.name]));
    },
  });

  const selectedId = selected?.id;
  const details = useQuery({
    queryKey: ['enrollment-review-details', selectedId, selected?.version],
    enabled: isOnline && Boolean(selected),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!selected || !client) throw new Error('Select a learner to continue.');
      const { data, error } = await client.from('learner_profiles').select('*')
        .eq('user_id', selected.learner_user_id).returns<Record<string, unknown>[]>().maybeSingle();
      if (error) throw new Error(error.message);
      return { ...selected, learner_profiles: data };
    },
  });

  const readiness = useQuery({
    queryKey: ['enrollment-review-readiness', selectedId, selected?.version],
    enabled: isOnline && canReview && Boolean(details.data) && Boolean(selectedId),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client || !selectedId) throw new Error('Select an application to continue.');
      const result = await client.rpc('get_enrollment_readiness', { p_application_ids: [selectedId] });
      if (result.error) throw new Error(result.error.message);
      const rows = result.data as Readiness[] | null;
      const check = rows?.[0];
      if (!check) throw new Error('This application is no longer available for review.');
      return check;
    },
  });

  const priority = useQuery({
    queryKey: ['enrollment-review-priority', selectedId, selected?.version],
    enabled: isOnline && canReview && Boolean(details.data) && Boolean(selectedId),
    queryFn: async () => {
      const rows = await fetchPriority(selectedId ? [selectedId] : []);
      return rows === null ? null : rows[0] ?? null;
    },
  });

  const refresh = async () => {
    await Promise.all([
      queue.refetch(),
      queryClient.invalidateQueries({ queryKey: ['enrollment-review-readiness', selectedId] }),
      queryClient.invalidateQueries({ queryKey: ['enrollment-review-priority', selectedId] }),
      queryClient.invalidateQueries({ queryKey: ['trainee-records'] }),
    ]);
    refetchQuotas();
  };

  const closeDetails = () => {
    setSelected(null);
    setReturning(false);
    setReturnReason('');
    setBatchPrompt(null);
  };

  const reviewAction = useMutation({
    mutationFn: async (action: 'verify' | 'confirm' | 'confirm_next' | 'return') => {
      const client = getSupabaseClient();
      if (!client || !details.data || !isOnline || !canReview) throw new Error('Open the student details while online to continue.');
      const row = details.data;
      const viewed = await client.rpc('mark_enrollment_details_viewed', {
        p_application_id: row.id,
        p_application_version: row.version,
        p_profile_version: row.learner_profiles?.version ?? null,
      });
      if (viewed.error) throw new Error(viewed.error.message);
      const result = action === 'confirm' || action === 'confirm_next'
        ? await client.rpc('confirm_enrollment_application', {
            p_application_id: row.id,
            p_accept_next_batch: action === 'confirm_next',
          })
        : await client.rpc('review_enrollment_application', {
            p_application_id: row.id,
            p_action: action,
            p_reason: action === 'return' ? returnReason.trim() : null,
          });
      if (result.error) throw new Error(result.error.message);
      return { action, row: result.data as EnrollmentRow };
    },
    onSuccess: async ({ action, row }) => {
      if (action === 'verify') {
        toast.success('Requirements completed. You can now confirm enrollment.');
        setSelected((current) => current && { ...current, ...row });
      } else {
        toast.success(action === 'return' ? 'Application unsubmitted. The learner can see your reason.'
          : `Enrollment confirmed. Scholar ID: ${row.scholar_id}.`);
        closeDetails();
      }
      await refresh();
    },
    onError: (error: Error) => {
      const parsed = parseConfirmError(error.message);
      if (parsed.kind === 'next_batch') {
        setBatchPrompt(parsed.text);
      } else {
        setBatchPrompt(null);
        toast.error(parsed.kind === 'all_full'
          ? 'All batches for this course are full. The completed application stays in the queue until a slot opens.'
          : parsed.text);
      }
      void refresh();
    },
  });

  const rows = queue.data?.rows ?? [];
  const page = usePagination({ totalRecords: rows.length, initialPageSize: 10 });
  const currentCheck = readiness.data;
  const complete = currentCheck?.score === 100 && !readiness.isFetching && !readiness.isError;
  const quotaFull = selected ? isConfirmBlocked(quotaStatuses, selected.institution_id, selected.course_id) : false;
  const busy = reviewAction.isPending || !isOnline;
  const canReturn = selected?.application_status === 'submitted';
  const currentPriority = priority.data;
  // Before the priority rule is installed in the database, fall back to the full checklist.
  const priorityReady = currentPriority === null ? complete : Boolean(currentPriority?.ready) && !priority.isFetching;
  const canConfirm = currentPriority === null
    ? selected?.application_status === 'verified' && complete && !quotaFull
    : canConfirmEnrollment({ status: selected?.application_status, priorityReady, quotaFull });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-900">
          <ClipboardCheck className="h-6 w-6 text-teal-700" /> Enrollment Review
        </h1>
        <Button size="sm" variant="outline" disabled={!isOnline || queue.isFetching} onClick={() => void queue.refetch()}>
          {queue.isFetching ? 'Refreshing…' : 'Refresh Queue'}
        </Button>
      </div>

      <QuotaStatusPanel statuses={quotaStatuses} campusNames={campusNames} courseNames={courseNames.data ?? {}} />

      <Card>
        <CardHeader>
          <CardTitle>Applications for Review ({rows.length})</CardTitle>
          <CardDescription>Open the student details to check requirements. Once the 4 priority documents (Registration Form, PSA Birth Certificate, Valid ID and ID Picture) are uploaded, you can confirm enrollment.</CardDescription>
        </CardHeader>
        <CardContent>
          {queue.isError && <p role="alert" className="text-sm text-red-700">{queue.error.message}</p>}
          {!isOnline && <p className="text-sm text-slate-600">Connect to the internet to review applications.</p>}
          {!queue.isError && isOnline && rows.length === 0 && (
            <p className="py-6 text-center text-sm text-slate-500">{queue.isFetching ? 'Loading applications…' : 'No applications awaiting review or confirmation.'}</p>
          )}
          {rows.length > 0 && (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b text-xs uppercase text-slate-500">
                    <tr>
                      <th className="py-2 pr-4">Reference</th>
                      <th className="py-2 pr-4">Learner</th>
                      <th className="py-2 pr-4">Completeness</th>
                      <th className="py-2 pr-4">Status</th>
                      <th className="py-2">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.slice(page.startIndex, page.endIndex).map((row) => {
                      const check = queue.data?.checks.find((item) => item.application_id === row.id);
                      const rowPriority = queue.data?.priorities.find((item) => item.application_id === row.id);
                      return (
                        <tr key={row.id}>
                          <td className="py-2.5 pr-4 font-mono text-xs">{row.reference_no}</td>
                          <td className="py-2.5 pr-4 font-medium">{row.learner_name}</td>
                          <td className="py-2.5 pr-4">
                            {check ? <Badge variant={check.score === 100 ? 'success' : 'warning'}>{check.score}%</Badge> : '—'}
                            {rowPriority?.ready && <Badge variant="success" className="ml-1.5">Ready to enroll</Badge>}
                            {check?.requirements.filter((r) => r.status !== 'Complete').map((r) => (
                              <p key={r.key} className="mt-1 text-xs text-slate-600">{getDocumentLabel(r.key)} · {r.status}</p>
                            ))}
                          </td>
                          <td className="py-2.5 pr-4 capitalize">{row.application_status === 'verified' ? 'Completed' : row.application_status.replaceAll('_', ' ')}</td>
                          <td className="py-2.5">
                            <Button size="sm" variant="outline" disabled={!isOnline} onClick={() => setSelected(row)}>
                              <Eye className="h-3.5 w-3.5" /> View Details
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="mt-4 border-t border-slate-100 pt-4">
                <Pagination currentPage={page.currentPage} totalPages={page.totalPages} totalRecords={rows.length}
                  pageSize={page.pageSize} onPageChange={page.goToPage} onPageSizeChange={page.setPageSize} />
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {selected && !details.data && (
        <AppDialog open onOpenChange={(open) => !open && closeDetails()} title="Student Details"
          description={details.error?.message ?? 'Loading the registration…'} />
      )}
      {details.data && (
        <StudentDossierDrawer
          key={details.data.id}
          record={details.data}
          canEdit={false}
          canReviewDocuments={canReview}
          onClose={closeDetails}
          onUpdated={refresh}
          reviewPanel={canReview && (
            <section className="space-y-3 border-t bg-white px-6 py-4" aria-label="Enrollment decision">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-semibold">Verification Checklist</h3>
                {currentCheck && <Badge variant={complete ? 'success' : 'warning'}>{currentCheck.score}% complete</Badge>}
              </div>
              {readiness.isError && <p role="alert" className="text-sm text-red-700">{readiness.error.message}</p>}
              <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-slate-700">
                {currentCheck?.requirements.map((item) => (
                  <li key={item.key}>
                    {getDocumentLabel(item.key)} · <strong>{item.status}</strong>
                    {Boolean(item.missing_fields?.length) && <p className="text-xs">{item.missing_fields?.join(', ')}</p>}
                  </li>
                ))}
              </ul>
              {currentPriority && (
                <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3">
                  <p className="text-sm font-semibold text-slate-900">
                    Needed to enroll: {currentPriority.items.filter((i) => i.status === 'Uploaded' || i.status === 'Verified').length} of 4 priority documents
                  </p>
                  <ul className="mt-1 flex flex-wrap gap-x-5 gap-y-1 text-sm text-slate-700">
                    {currentPriority.items.map((item) => (
                      <li key={item.key}>{getDocumentLabel(item.key)} · <strong>{item.status}</strong></li>
                    ))}
                  </ul>
                  <p className="mt-1 text-xs text-slate-600">
                    {currentPriority.ready
                      ? 'The 4 priority documents are in. You can confirm enrollment now; the other documents can follow later.'
                      : 'Confirm Enrollment appears once all 4 are uploaded and none is returned.'}
                  </p>
                </div>
              )}
              {batchPrompt && <p className="text-sm text-amber-800">{batchPrompt}</p>}
              {returning && (
                <div className="space-y-1">
                  <Label htmlFor="return_reason">Reason visible to the learner</Label>
                  <Input id="return_reason" value={returnReason} onChange={(e) => setReturnReason(e.target.value)}
                    placeholder="Explain what the learner needs to correct" />
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                {returning ? (
                  <>
                    <Button size="sm" variant="destructive" disabled={busy || returnReason.trim().length < 5}
                      onClick={() => reviewAction.mutate('return')}>Unsubmit Application</Button>
                    <Button size="sm" variant="outline" onClick={() => setReturning(false)}>Back</Button>
                  </>
                ) : (
                  <>
                    {(canConfirm || quotaFull) && (selected?.application_status === 'submitted' || selected?.application_status === 'verified') && (
                      <Button size="sm" disabled={busy || !canConfirm}
                        onClick={() => reviewAction.mutate(batchPrompt ? 'confirm_next' : 'confirm')}>
                        {quotaFull ? 'Quota Full' : batchPrompt ? 'Confirm in Next Batch' : 'Confirm Enrollment'}
                      </Button>
                    )}
                    {canReturn && (
                      <>
                        {complete && (
                          <Button size="sm" variant="outline" disabled={busy} onClick={() => reviewAction.mutate('verify')}>
                            Mark Requirements Completed
                          </Button>
                        )}
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => setReturning(true)}>Return / Unsubmit</Button>
                      </>
                    )}
                  </>
                )}
              </div>
            </section>
          )}
        />
      )}
    </div>
  );
}

interface TraineeRecordRow extends FullTraineeRecordRow {
  completed_at?: string | null;
  registration_snapshot?: Record<string, unknown> | null;
  learner_profiles?: {
    uli_number: string | null;
    first_name: string;
    last_name: string;
    birthdate: string | null;
    [key: string]: unknown;
  } | null;
}

interface DuplicateCandidateRow {
  profile_id: string;
  user_id: string;
  full_name: string;
  uli_number: string | null;
  birthdate: string | null;
  match_reason: string;
}

interface ForwardingBatchRow {
  id: string;
  reference_code: string;
  institution_id: string;
  course_id: string;
  status: string;
  application_count: number;
  summary_filename: string;
  forwarded_at: string;
}

export function TraineeRecordsPage() {
  const profile = useAuthStore((s) => s.profile);
  const isOnline = useConnectivityStore((s) => s.isOnline);
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState<'directory' | 'forwarding'>('directory');
  const [search, setSearch] = React.useState('');
  const [showArchived, setShowArchived] = React.useState(false);
  const [completingRow, setCompletingRow] = React.useState<TraineeRecordRow | null>(null);
  const [completionReason, setCompletionReason] = React.useState('');
  const [learnerId, setLearnerId] = React.useState<string | null>(null);
  const [selectedRecord, setSelectedRecord] = React.useState<TraineeRecordRow | null>(null);
  const [editingRow, setEditingRow] = React.useState<TraineeRecordRow | null>(null);
  const [uliInput, setUliInput] = React.useState('');
  const [editReason, setEditReason] = React.useState('');
  const [duplicates, setDuplicates] = React.useState<DuplicateCandidateRow[]>([]);

  const canMutateRecords =
    profile?.role === 'registrar' ||
    profile?.role === 'institutional_administrator' ||
    profile?.role === 'system_administrator';

  const recordsQuery = useQuery<TraineeRecordRow[]>({
    queryKey: ['trainee-records', isOnline, profile?.id],
    enabled: Boolean(profile?.id),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!isOnline || !isSupabaseConfigured || !client) {
        if (!profile?.id) return [];
        const cached = await offlineDb.cachedTraineeDirectory
          .where('userId')
          .equals(profile.id)
          .toArray();
        return cached
          .filter((row) => traineeStatuses.includes(row.applicationStatus))
          .map((row) => ({
            id: row.applicationId,
            reference_no: row.referenceNo,
            learner_user_id: row.learnerUserId,
            institution_id: row.institutionId,
            course_id: row.courseId,
            learner_name: row.learnerName,
            email: row.email,
            scholarship_package: row.scholarshipPackage,
            application_status: row.applicationStatus,
            record_completeness: row.recordCompleteness,
            scholar_id: row.scholarId,
            forwarding_id: row.forwardingId,
            archived_at: row.archivedAt,
            completed_at: row.completedAt ?? null,
            courses: { name: row.courseName, code: row.courseCode },
            institutions: { name: row.institutionName, code: row.institutionCode },
            learner_profiles: (row.learnerProfileJson as TraineeRecordRow['learner_profiles']) ?? null,
          }));
      }

      const apps: TraineeRecordRow[] = [];
      for (let offset = 0; ; offset += 200) {
        const result = await client.from('enrollment_applications')
          .select('id, reference_no, learner_user_id, institution_id, course_id, learner_name, email, application_status, record_completeness, scholar_id, forwarding_id, archived_at, completed_at, registration_snapshot, courses(name, code), institutions(name, code)')
          .in('application_status', traineeStatuses)
          .order('created_at', { ascending: false }).order('id')
          .range(offset, offset + 199);
        if (result.error) throw new Error(result.error.message);
        const page = (result.data ?? []) as TraineeRecordRow[];
        apps.push(...page);
        if (page.length < 200) break;
      }

      const userIds = Array.from(new Set(apps.map((a) => a.learner_user_id)));
      if (userIds.length === 0) return [];

      const lpByUser = new Map<string, TraineeRecordRow['learner_profiles']>();
      for (let offset = 0; offset < userIds.length; offset += 200) {
        const result = await client.from('learner_profiles').select('*').in('user_id', userIds.slice(offset, offset + 200));
        if (result.error) throw new Error(result.error.message);
        for (const lp of (result.data ?? []) as Array<NonNullable<TraineeRecordRow['learner_profiles']> & { user_id: string }>) {
          lpByUser.set(lp.user_id, lp);
        }
      }

      const hydrated = apps.map((a) => {
        const live = lpByUser.get(a.learner_user_id) ?? null;
        const matchedLp = a.archived_at && a.registration_snapshot
          ? ({ ...live, ...a.registration_snapshot, uli_number: live?.uli_number ?? null } as TraineeRecordRow['learner_profiles'])
          : live;
        const pkg = typeof matchedLp?.scholarship_package === 'string' ? matchedLp.scholarship_package : null;
        return {
          ...a,
          scholarship_package: pkg,
          learner_profiles: matchedLp,
        };
      });

      // Keep local role-scoped directory synchronized safely for offline access
      if (profile?.id) {
        const nowIso = new Date().toISOString();
        await safeDexieWrite(() =>
          offlineDb.cachedTraineeDirectory.bulkPut(
            hydrated.map((h) => {
              const cObj = Array.isArray(h.courses) ? h.courses[0] : h.courses;
              const iObj = Array.isArray(h.institutions) ? h.institutions[0] : h.institutions;
              return {
                id: `${profile.id}:${h.id}`,
                userId: profile.id,
                applicationId: h.id,
                institutionId: h.institution_id,
                referenceNo: h.reference_no,
                learnerUserId: h.learner_user_id,
                learnerName: h.learner_name,
                email: h.email ?? '',
                courseId: h.course_id,
                courseName: cObj?.name ?? 'Program',
                courseCode: cObj?.code ?? 'TESDA',
                institutionName: iObj?.name ?? 'Institution',
                institutionCode: iObj?.code ?? 'INST',
                scholarshipPackage: h.scholarship_package ?? null,
                applicationStatus: h.application_status,
                recordCompleteness: h.record_completeness,
                scholarId: h.scholar_id,
                forwardingId: h.forwarding_id,
                archivedAt: h.archived_at,
                completedAt: h.completed_at ?? null,
                learnerProfileJson: (h.learner_profiles as Record<string, unknown>) ?? null,
                updatedAt: nowIso,
              };
            }),
          ),
        );
      }

      return hydrated;
    },
  });

  const forwardingsQuery = useQuery<ForwardingBatchRow[]>({
    queryKey: ['forwarding-batches'],
    enabled: isSupabaseConfigured && Boolean(profile?.id) && tab === 'forwarding',
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const { data, error } = await client
        .from('enrollment_batch_forwardings')
        .select('id, reference_code, institution_id, course_id, status, application_count, summary_filename, forwarded_at')
        .order('forwarded_at', { ascending: false })
        .limit(50)
        .returns<ForwardingBatchRow[]>();
      if (error) throw new Error(error.message);
      return data ?? [];
    },
  });

  const groups = new Map<string, [TraineeRecordRow, ...TraineeRecordRow[]]>();
  for (const row of recordsQuery.data ?? []) {
    const group = groups.get(row.learner_user_id);
    if (group) {
      const i = row.course_id ? group.findIndex((entry) => entry.course_id === row.course_id && entry.institution_id === row.institution_id) : -1;
      if (i < 0) group.push(row);
      else if (group[i]?.archived_at && !row.archived_at) group[i] = row;
    }
    else groups.set(row.learner_user_id, [row]);
  }
  const courseName = (row: TraineeRecordRow) => (Array.isArray(row.courses) ? row.courses[0]?.name : row.courses?.name) ?? 'Course record';
  const searchTerm = search.trim().toLowerCase();
  const filteredRows = Array.from(groups, ([id, courses]) => ({
    id, courses, head: courses.find((row) => !row.archived_at) ?? courses[0],
  })).filter(({ head, courses }) =>
    (showArchived || !head.archived_at) && courses.some((row) =>
      [row.learner_name, row.reference_no, row.scholar_id, row.learner_profiles?.uli_number, courseName(row)]
        .some((value) => value?.toLowerCase().includes(searchTerm))));
  const learnerCourses = learnerId ? groups.get(learnerId) ?? [] : [];
  const learner = learnerCourses.find((row) => !row.archived_at) ?? learnerCourses[0];

  const unforwardedConfirmed = (recordsQuery.data ?? []).filter(
    (r) => r.application_status === 'confirmed' && !r.archived_at && !r.forwarding_id && r.course_id,
  );

  const recordsPagination = usePagination({
    totalRecords: filteredRows.length,
    initialPageSize: 10,
  });
  const pagedRecords = filteredRows.slice(recordsPagination.startIndex, recordsPagination.endIndex);

  const forwardings = forwardingsQuery.data ?? [];
  const forwardingsPagination = usePagination({
    totalRecords: forwardings.length,
    initialPageSize: 10,
  });
  const pagedForwardings = forwardings.slice(forwardingsPagination.startIndex, forwardingsPagination.endIndex);

  const updateUliMutation = useMutation({
    mutationFn: async () => {
      const client = getSupabaseClient();
      if (!client || !profile || !editingRow) throw new Error('Select a trainee record first.');
      if (editingRow.application_status !== 'confirmed') {
        throw new Error('TESDA Main ULI can only be encoded AFTER enrollment status is Confirmed.');
      }
      if (editReason.trim().length < 5) {
        throw new Error('Provide an explicit audit reason (at least 5 characters) before modifying confirmed trainee ULI data.');
      }

      const { error: uliErr } = await client
        .from('learner_profiles')
        .update({
          uli_number: uliInput.trim() || null,
          uli_assigned_at: new Date().toISOString(),
          uli_assigned_by_user_id: profile.id,
        })
        .eq('user_id', editingRow.learner_user_id);
      if (uliErr) throw new Error(uliErr.message);

      await client.from('security_audit_logs').insert({
        actor_user_id: profile.id,
        institution_id: editingRow.institution_id,
        event: 'trainee_uli_updated',
        description: `Updated ULI for ${editingRow.reference_no}: ${editReason.trim()}`,
        metadata: {
          reference_no: editingRow.reference_no,
          learner_user_id: editingRow.learner_user_id,
          new_uli: uliInput.trim() || null,
          reason: editReason.trim(),
        },
      });
    },
    onSuccess: async () => {
      toast.success('Trainee ULI updated and audit reason logged.');
      setEditingRow(null);
      setUliInput('');
      setEditReason('');
      await queryClient.invalidateQueries({ queryKey: ['trainee-records'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const archiveToggleMutation = useMutation({
    mutationFn: async (row: TraineeRecordRow) => {
      const client = getSupabaseClient();
      if (!client || !profile) throw new Error('Authenticated Registrar session required.');
      const archiving = !row.archived_at;
      const { error } = await client
        .from('enrollment_applications')
        .update({
          archived_at: archiving ? new Date().toISOString() : null,
          archived_by_user_id: archiving ? profile.id : null,
          archive_reason: archiving ? 'Archived by Registrar record review' : 'Restored by Registrar record review',
        })
        .eq('id', row.id);
      if (error) throw new Error(error.message);
      await client.from('security_audit_logs').insert({
        actor_user_id: profile.id,
        institution_id: row.institution_id,
        event: archiving ? 'trainee_record_archived' : 'trainee_record_restored',
        description: `${archiving ? 'Archived' : 'Restored'} trainee record ${row.reference_no}.`,
      });
    },
    onSuccess: async () => {
      toast.success('Updated trainee record archive status and audit trail.');
      await queryClient.invalidateQueries({ queryKey: ['trainee-records'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const completeCourse = useMutation({
    mutationFn: async (row: TraineeRecordRow) => {
      const client = getSupabaseClient();
      if (!client || !isOnline) throw new Error('Connect to the internet to complete an enrollment.');
      const { error } = await client.rpc('complete_enrollment_course', { p_application_id: row.id, p_reason: completionReason.trim() });
      if (error) throw new Error(error.message);
    },
    onSuccess: async () => {
      setCompletingRow(null);
      setCompletionReason('');
      toast.success('Course completed. The enrollment is now in the archive.');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['trainee-records'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-users'] }),
      ]);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const forwardBatchMutation = useMutation({
    mutationFn: async () => {
      const client = getSupabaseClient();
      if (!client || !profile) throw new Error('Authenticated Registrar session required.');
      const first = unforwardedConfirmed[0];
      if (!first) throw new Error('No confirmed unforwarded scholars available.');
      const matching = unforwardedConfirmed.filter(
        (r) => r.institution_id === first.institution_id && r.course_id === first.course_id,
      );
      const refCode = `FWD-${new Date().getUTCFullYear()}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      const filename = `${refCode}.csv`;
      const storagePath = `${first.institution_id}/forwardings/${filename}`;

      const csvHeader = ['Reference No', 'Scholar ID', 'Trainee Name'].map((h) => sanitizeCsvCell(h)).join(',');
      const csvRows = matching.map((r) => [r.reference_no, r.scholar_id ?? '', r.learner_name].map((c) => sanitizeCsvCell(c)).join(','));
      const csvBlob = new Blob([`\uFEFF${[csvHeader, ...csvRows].join('\n')}\n`], { type: 'text/csv;charset=utf-8;' });

      await client.storage.from('forwarding-summaries').upload(storagePath, csvBlob, {
        contentType: 'text/csv',
        upsert: false,
      });

      const { data: createdFwd, error: fwdErr } = await client
        .from('enrollment_batch_forwardings')
        .insert({
          reference_code: refCode,
          institution_id: first.institution_id,
          course_id: first.course_id,
          forwarded_by_user_id: profile.id,
          application_count: matching.length,
          summary_path: storagePath,
          summary_filename: filename,
        })
        .select('id')
        .single();
      if (fwdErr || !createdFwd) throw new Error(fwdErr?.message ?? 'Failed to record batch forwarding.');

      const { error: linkErr } = await client
        .from('enrollment_applications')
        .update({ forwarding_id: createdFwd.id })
        .in('id', matching.map((m) => m.id));
      if (linkErr) throw new Error(linkErr.message);
    },
    onSuccess: async () => {
      toast.success('Forwarded confirmed scholar cohort cleanly.');
      await queryClient.invalidateQueries({ queryKey: ['trainee-records'] });
      await queryClient.invalidateQueries({ queryKey: ['forwarding-batches'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  async function handleCheckDuplicates(row: TraineeRecordRow) {
    const client = getSupabaseClient();
    if (!client) return;
    const first = row.learner_profiles?.first_name ?? row.learner_name.split(' ')[0] ?? '';
    const last = row.learner_profiles?.last_name ?? row.learner_name.split(' ').slice(-1)[0] ?? '';

    const { data, error } = (await client.rpc('detect_duplicate_learner_candidates', {
      p_institution_id: row.institution_id,
      p_first_name: first,
      p_last_name: last,
      p_birthdate: row.learner_profiles?.birthdate ?? null,
      p_email: null,
      p_uli_number: row.learner_profiles?.uli_number ?? null,
      p_exclude_user_id: row.learner_user_id,
    })) as { data: DuplicateCandidateRow[] | null; error: { message: string } | null };

    if (error) {
      toast.error(error.message);
      return;
    }
    const found = data ?? [];
    setDuplicates(found);
    if (found.length === 0) {
      toast.success(`No duplicate profile candidates detected for ${row.learner_name}.`);
    } else {
      toast.warning(`Detected ${found.length} potential duplicate candidate(s) for manual registrar review.`);
    }
  }

  function handleDownloadForwardingCsv() {
    const headers = ['Trainee Name', 'ULI Number', 'Courses', 'Scholar IDs'];
    const lines = [
      headers.map(sanitizeCsvCell).join(','),
      ...filteredRows.map(({ head, courses }) => [
        head.learner_name,
        head.learner_profiles?.uli_number ?? 'Pending ULI',
        courses.map(courseName).join(' | '),
        courses.flatMap((row) => row.scholar_id ?? []).join(' | '),
      ].map(sanitizeCsvCell).join(',')),
    ];
    const csv = `${lines.join('\n')}\n`;
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `forwarding-batch-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success(`Exported ${filteredRows.length} trainee row(s) into formula-safe UTF-8 CSV.`);
  }

  return (
    <div className="space-y-6">
      <AppDialog open={Boolean(completingRow)} onOpenChange={(open) => !open && setCompletingRow(null)}
        title="Confirm course completion"
        description={`Archive ${completingRow?.learner_name ?? 'the learner'}’s completed enrollment. Their existing account can be used to apply for another course.`}
        footer={<>
          <Button variant="outline" disabled={completeCourse.isPending} onClick={() => setCompletingRow(null)}>Back</Button>
          <Button disabled={completeCourse.isPending || completionReason.trim().length < 5} onClick={() => completingRow && completeCourse.mutate(completingRow)}>
            Mark Complete
          </Button>
        </>}>
        <Label htmlFor="completion_reason">Completion evidence or notes</Label>
        <Input id="completion_reason" className="mt-1" value={completionReason} onChange={(event) => setCompletionReason(event.target.value)}
          placeholder="For example, checked the final training record" />
      </AppDialog>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-900">
            <Users className="h-6 w-6 text-teal-700" />
            Trainee Records, ULI &amp; Batch Forwarding
          </h1>
          <p className="text-sm text-slate-500">
            Select a trainee to see their course history and documents.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant={tab === 'directory' ? 'secondary' : 'outline'} onClick={() => setTab('directory')}>
            Trainee Directory
          </Button>
          <Button type="button" size="sm" variant={tab === 'forwarding' ? 'secondary' : 'outline'} onClick={() => setTab('forwarding')}>
            Forwarded Batches ({unforwardedConfirmed.length} Ready)
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void downloadMis0301Pdf(createEmptyMis0301Values(), 'blank')}
          >
            <Download className="h-3.5 w-3.5" /> Blank MIS 03-01 PDF
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={handleDownloadForwardingCsv}>
            Export CSV
          </Button>
        </div>
      </div>

      {!canMutateRecords && (
        <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
          Read-only view: Only Registrar and Administrators may edit trainee profiles, ULI, and documents.
        </div>
      )}

      <AppDialog open={Boolean(learner)} onOpenChange={(open) => !open && setLearnerId(null)}
        title={learner?.learner_name ?? 'Course History'}
        description={`ULI ${learner?.learner_profiles?.uli_number ?? 'Unassigned'} · ${learnerCourses.length} course record(s)`}>
        <div className="max-h-[52vh] space-y-2 overflow-auto">
          {learnerCourses.map((row) => (
            <section key={row.id} className="space-y-2 rounded-lg border p-3">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <strong className="text-sm">{courseName(row)}</strong>
                <Badge variant={row.archived_at ? 'outline' : 'success'}>
                  {row.completed_at ? 'Course Completed' : row.archived_at ? 'Archived' : 'Enrolled'}
                </Badge>
              </div>
              <p className="text-xs text-slate-600">{row.reference_no} · {row.scholar_id ?? 'Scholar ID pending'}</p>
              <div className="flex flex-wrap gap-1.5">
                <Button size="sm" variant="secondary" onClick={() => { setLearnerId(null); setSelectedRecord(row); }}>
                  <Eye className="h-3.5 w-3.5" /> View Record &amp; Docs
                </Button>
                {canMutateRecords && !row.completed_at && (
                  <>
                    <Button size="sm" variant="ghost" disabled={!isOnline || archiveToggleMutation.isPending}
                      onClick={() => archiveToggleMutation.mutate(row)}>
                      <Archive className="h-3.5 w-3.5" /> {row.archived_at ? 'Restore' : 'Archive'}
                    </Button>
                    <Button size="sm" variant="outline" disabled={!isOnline}
                      onClick={() => { setLearnerId(null); setCompletionReason(''); setCompletingRow(row); }}>
                      Mark Course Complete
                    </Button>
                  </>
                )}
              </div>
            </section>
          ))}
        </div>
      </AppDialog>
      {selectedRecord && (
        <StudentDossierDrawer
          record={selectedRecord}
          canEdit={canMutateRecords && !selectedRecord.archived_at}
          onClose={() => { setLearnerId(selectedRecord.learner_user_id); setSelectedRecord(null); }}
          onUpdated={async () => {
            const refreshed = await recordsQuery.refetch();
            const latest = refreshed.data?.find((row) => row.id === selectedRecord.id) ?? null;
            setSelectedRecord(latest);
          }}
        />
      )}

      {tab === 'directory' && (
        <>
          <TraineesByBatchCard />
          <Card>
            <CardContent className="flex flex-wrap items-center gap-3 p-4">
              <div className="relative min-w-[240px] flex-1">
                <Search className="absolute top-2.5 left-3 h-4 w-4 text-slate-400" />
                <Input
                  className="pl-9"
                  placeholder="Search trainee name, reference no, scholar ID, or ULI..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700">
                <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
                Include Archived Records
              </label>
            </CardContent>
          </Card>

          {editingRow && canMutateRecords && (
            <Card className="border-teal-300 bg-teal-50/40">
              <CardHeader>
                <CardTitle className="text-base">Update ULI for {editingRow.learner_name}</CardTitle>
                <CardDescription>
                  Reference: {editingRow.reference_no}. A mandatory reason is logged immutably to security_audit_logs.
                </CardDescription>
              </CardHeader>
              <CardContent className="grid gap-3 md:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="uli_input">Unique Learner Identifier (ULI)</Label>
                  <Input id="uli_input" value={uliInput} onChange={(e) => setUliInput(e.target.value)} placeholder="e.g., TESDA-ULI-2026-001" />
                </div>
                <div className="space-y-1 md:col-span-2">
                  <Label htmlFor="edit_reason">Audit Reason (Mandatory)</Label>
                  <Input id="edit_reason" value={editReason} onChange={(e) => setEditReason(e.target.value)} placeholder="Verified against registry" />
                </div>
                <div className="flex gap-2 md:col-span-3">
                  <Button type="button" size="sm" disabled={updateUliMutation.isPending} onClick={() => updateUliMutation.mutate()}>
                    {updateUliMutation.isPending ? 'Saving...' : 'Save ULI & Audit Entry'}
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => setEditingRow(null)}>
                    Cancel
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}

          {duplicates.length > 0 && (
            <Card className="border-amber-300 bg-amber-50">
              <CardHeader>
                <CardTitle className="text-sm text-amber-900">Duplicate Candidates Found (Manual Review Required)</CardTitle>
                <CardDescription>TCTESDAConnect never auto-merges learner profiles by name alone.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-1.5 text-xs text-amber-900">
                {duplicates.map((d) => (
                  <div key={d.profile_id} className="rounded border border-amber-200 bg-white px-3 py-2">
                    <strong>{d.full_name}</strong> • ULI: {d.uli_number ?? 'None'} • Reason: {d.match_reason}
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle>Trainee Records Directory ({filteredRows.length})</CardTitle>
            </CardHeader>
            <CardContent>
              {recordsQuery.isError ? (
                <p role="alert" className="text-sm text-red-700">{recordsQuery.error.message}</p>
              ) : recordsQuery.isFetching ? (
                <p className="text-sm text-slate-500">Loading trainee records...</p>
              ) : filteredRows.length === 0 ? (
                <div className="flex items-start gap-2.5 text-sm text-slate-600">
                  <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
                  <span>
                    {isSupabaseConfigured
                      ? 'No trainee records match the active search or archive filter.'
                      : 'Connect Supabase PostgreSQL environment to query live trainee records, verify ULI uniqueness, and audit updates.'}
                  </span>
                </div>
              ) : (
                <>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 text-xs uppercase text-slate-500">
                        <th className="py-2 pr-4">Trainee</th>
                        <th className="py-2 pr-4">ULI</th>
                        <th className="py-2 pr-4">Courses</th>
                        <th className="py-2">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {pagedRecords.map(({ id, head, courses }) => (
                        <tr key={id}>
                          <td className="py-2.5 pr-4">
                            <button className="text-left font-medium text-teal-800 hover:underline" onClick={() => setLearnerId(id)}>
                              {head.learner_name}
                            </button>
                          </td>
                          <td className="py-2.5 pr-4 font-mono text-xs">{head.learner_profiles?.uli_number ?? 'Unassigned'}</td>
                          <td className="py-2.5 pr-4">{courses.length}</td>
                          <td className="py-2.5">
                            <div className="flex flex-wrap gap-1.5">
                              <Button size="sm" variant="secondary" onClick={() => setLearnerId(id)}>
                                <Eye className="h-3.5 w-3.5" /> View Learner
                              </Button>
                              {canMutateRecords && !head.archived_at && (
                                <Button size="sm" variant="outline" onClick={() => {
                                  setEditingRow(head);
                                  setUliInput(head.learner_profiles?.uli_number ?? '');
                                  setEditReason('');
                                }}>Encode ULI</Button>
                              )}
                              {canMutateRecords && <Button size="sm" variant="ghost" disabled={!isOnline}
                                onClick={() => void handleCheckDuplicates(head)}>Check Duplicates</Button>}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="mt-4 border-t border-slate-100 pt-4">
                  <Pagination
                    currentPage={recordsPagination.currentPage}
                    totalPages={recordsPagination.totalPages}
                    totalRecords={filteredRows.length}
                    pageSize={recordsPagination.pageSize}
                    onPageChange={recordsPagination.goToPage}
                    onPageSizeChange={recordsPagination.setPageSize}
                  />
                </div>
              </>
            )}
            </CardContent>
          </Card>
        </>
      )}

      {tab === 'forwarding' && (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle>Confirmed Batch Forwarding (`enrollment_batch_forwardings`)</CardTitle>
              <CardDescription>Groups confirmed institutional scholars by course for training batch assignment.</CardDescription>
            </div>
            {canMutateRecords && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={forwardBatchMutation.isPending || unforwardedConfirmed.length === 0}
                onClick={() => forwardBatchMutation.mutate()}
              >
                <Send className="h-3.5 w-3.5" /> Forward Ready Confirmed Scholars ({unforwardedConfirmed.length})
              </Button>
            )}
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            {forwardings.length === 0 ? (
              <p className="text-slate-500">
                {isSupabaseConfigured ? 'No forwarding batches logged yet.' : 'Connect Supabase to record and audit confirmed batch forwardings.'}
              </p>
            ) : (
              <>
                {pagedForwardings.map((fwd) => (
                  <div key={fwd.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2">
                    <div>
                      <p className="font-mono text-xs font-semibold text-teal-800">{fwd.reference_code}</p>
                      <p className="text-xs text-slate-500">
                        {fwd.application_count} scholar(s) • {fwd.summary_filename} • {formatShortDateTime(fwd.forwarded_at)}
                      </p>
                    </div>
                    <Badge variant="info">{fwd.status}</Badge>
                  </div>
                ))}

                <div className="mt-4 border-t border-slate-100 pt-4">
                  <Pagination
                    currentPage={forwardingsPagination.currentPage}
                    totalPages={forwardingsPagination.totalPages}
                    totalRecords={forwardings.length}
                    pageSize={forwardingsPagination.pageSize}
                    onPageChange={forwardingsPagination.goToPage}
                    onPageSizeChange={forwardingsPagination.setPageSize}
                  />
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
