import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayGridPlugin from '@fullcalendar/daygrid';
import interactionPlugin from '@fullcalendar/interaction';
import FullCalendar from '@fullcalendar/react';
import timeGridPlugin from '@fullcalendar/timegrid';
import { useLiveQuery } from 'dexie-react-hooks';
import { CalendarDays, CloudOff, Eye, Plus, Trash2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { AppDialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Pagination, usePagination } from '@/components/ui/pagination';
import {
  expandAndSanitizeTargetRoles,
  getAllowedAnnouncementTargetsForRole,
  getAnnouncementTypeTheme,
  isUserAllowedToViewAnnouncement,
  type SelectableTargetGroup,
} from '@/lib/announcements/audienceRules';
import { loadCampuses, type CampusRow } from '@/lib/campuses';
import { offlineDb } from '@/lib/db/dexie';
import { isSupabaseConfigured } from '@/lib/env';
import { getSupabaseClient } from '@/lib/supabase';
import { generateStableId } from '@/lib/sync/syncEngine';
import { cn } from '@/lib/utils';
import { useAuthStore } from '@/stores/authStore';
import { useConnectivityStore } from '@/stores/connectivityStore';

interface LiveScheduleRow {
  id: string;
  institution_id: string;
  course_id: string;
  code: string;
  name: string;
  capacity: number;
  scheduled_hours: number | null;
  venue: string | null;
  status: 'upcoming' | 'in_training' | 'completed' | 'cancelled';
  starts_at: string | null;
  ends_at: string | null;
  next_class_at: string | null;
  courses: { name: string; training_hours: number | null } | Array<{ name: string; training_hours: number | null }> | null;
  institutions: { code: string } | Array<{ code: string }> | null;
}

interface ScheduledEventRow {
  id: string;
  institution_id: string | null;
  author_user_id: string | null;
  title: string;
  body: string;
  target_roles: string[];
  announcement_type: string;
  event_date: string;
  event_time: string | null;
}

function todayIso(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function TrainingSchedulesPage() {
  const profile = useAuthStore((s) => s.profile);
  const activeInstitutionId = useAuthStore((s) => s.activeInstitutionId);
  const offlineOptIn = useAuthStore((s) => s.offlineOptIn);
  const isOnline = useConnectivityStore((s) => s.isOnline);
  const queryClient = useQueryClient();
  const userId = profile?.id ?? '';

  const isSysAdmin = profile?.role === 'system_administrator';
  const canManageBatches =
    isSysAdmin || profile?.role === 'institutional_administrator';

  const allowedInstitutionIds = React.useMemo(
    () => new Set((profile?.institutions ?? []).map((i) => i.institutionId)),
    [profile?.institutions],
  );

  const allowedTargetOptions = React.useMemo(
    () => getAllowedAnnouncementTargetsForRole(profile?.role),
    [profile?.role],
  );

  const [tab, setTab] = React.useState<'calendar' | 'batches' | 'compliance'>('calendar');
  const [selectedInstitutionFilter, setSelectedInstitutionFilter] = React.useState('all');

  // Admin / Institutional Admin create & delete calendar schedule state
  const [createOpen, setCreateOpen] = React.useState(false);
  const [schedTitle, setSchedTitle] = React.useState('');
  const [schedDate, setSchedDate] = React.useState('');
  const [schedTime, setSchedTime] = React.useState('');
  const [schedBody, setSchedBody] = React.useState('');
  const [schedInstitutionId, setSchedInstitutionId] = React.useState('');
  const [schedGroups, setSchedGroups] = React.useState<SelectableTargetGroup[]>(() =>
    allowedTargetOptions.map((o) => o.id),
  );
  const [deletingEvent, setDeletingEvent] = React.useState<ScheduledEventRow | null>(null);

  React.useEffect(() => {
    setSchedGroups(allowedTargetOptions.map((o) => o.id));
  }, [allowedTargetOptions]);

  const campusesQuery = useQuery<CampusRow[]>({
    queryKey: ['schedule-campuses'],
    enabled: isSupabaseConfigured && isOnline && isSysAdmin,
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const { data } = await loadCampuses(client);
      return data;
    },
  });

  const liveSchedulesQuery = useQuery({
    queryKey: ['live-training-batches', userId],
    enabled: isSupabaseConfigured && isOnline && Boolean(userId),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const { data, error } = await client
        .from('training_batches')
        .select('id, institution_id, course_id, code, name, capacity, scheduled_hours, venue, status, starts_at, ends_at, next_class_at, courses(name, training_hours), institutions(code)')
        .is('archived_at', null)
        .order('starts_at', { ascending: true })
        .limit(100);
      if (error) throw new Error(error.message);

      const rows = (data ?? []) as LiveScheduleRow[];
      const syncedAt = new Date().toISOString();
      if (offlineOptIn && userId && rows.length > 0) {
        await offlineDb.cachedSchedules.bulkPut(
          rows.map((b) => {
            const c = Array.isArray(b.courses) ? b.courses[0] : b.courses;
            const inst = Array.isArray(b.institutions) ? b.institutions[0] : b.institutions;
            return {
              id: b.id,
              userId,
              institutionId: b.institution_id,
              institutionCode: inst?.code ?? 'INST',
              batchCode: b.code,
              batchName: b.name,
              courseName: c?.name ?? 'TESDA Program',
              venue: b.venue,
              status: b.status,
              startsAt: b.starts_at,
              endsAt: b.ends_at,
              nextClassAt: b.next_class_at,
              syncedAt,
            };
          }),
        );
      }
      return rows;
    },
  });

  const cachedSchedules = useLiveQuery(
    () => (userId ? offlineDb.cachedSchedules.where('userId').equals(userId).toArray() : []),
    [userId],
    [],
  );

  const liveScheduledAnnouncementsQuery = useQuery({
    queryKey: ['scheduled-announcements', userId],
    enabled: isSupabaseConfigured && isOnline && Boolean(userId),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const { data, error } = await client
        .from('announcements')
        .select('id, institution_id, author_user_id, title, body, target_roles, announcement_type, event_date, event_time')
        .eq('is_draft', false)
        .is('archived_at', null)
        .not('event_date', 'is', null)
        .order('event_date', { ascending: true })
        .limit(80)
        .returns<ScheduledEventRow[]>();
      if (error) return [];
      return data ?? [];
    },
  });

  const cachedAnnouncements = useLiveQuery(
    () => (userId ? offlineDb.cachedAnnouncements.where('userId').equals(userId).toArray() : []),
    [userId],
    [],
  );

  const scopedLiveBatches = React.useMemo(() => {
    const raw = liveSchedulesQuery.data ?? [];
    if (isSysAdmin) return raw;
    return raw.filter((b) => allowedInstitutionIds.has(b.institution_id));
  }, [liveSchedulesQuery.data, isSysAdmin, allowedInstitutionIds]);

  const scopedCachedBatches = React.useMemo(() => {
    if (isSysAdmin) return cachedSchedules;
    return cachedSchedules.filter((s) => allowedInstitutionIds.has(s.institutionId));
  }, [cachedSchedules, isSysAdmin, allowedInstitutionIds]);

  const scopedScheduledEvents = React.useMemo<ScheduledEventRow[]>(() => {
    const raw: ScheduledEventRow[] =
      isOnline && liveScheduledAnnouncementsQuery.data !== undefined
        ? liveScheduledAnnouncementsQuery.data
        : cachedAnnouncements
            .filter((a) => Boolean(a.eventDate))
            .map((a) => ({
              id: a.id,
              institution_id: a.institutionId,
              author_user_id: null,
              title: a.title,
              body: a.body,
              target_roles: a.targetRoles ?? [],
              announcement_type: a.announcementType ?? 'schedule',
              event_date: a.eventDate ?? '',
              event_time: a.eventTime ?? null,
            }));

    return raw.filter((ev) => {
      if (!isSysAdmin && ev.institution_id && !allowedInstitutionIds.has(ev.institution_id)) {
        return false;
      }
      return isUserAllowedToViewAnnouncement({
        role: profile?.role,
        userId,
        authorUserId: ev.author_user_id,
        targetRoles: ev.target_roles,
      });
    });
  }, [isOnline, liveScheduledAnnouncementsQuery.data, cachedAnnouncements, isSysAdmin, allowedInstitutionIds, profile?.role, userId]);

  const updateBatchStatusMutation = useMutation({
    mutationFn: async ({ batchId, nextStatus }: { batchId: string; nextStatus: LiveScheduleRow['status'] }) => {
      const client = getSupabaseClient();
      if (!client) throw new Error('Supabase unavailable.');
      const { error } = await client.from('training_batches').update({ status: nextStatus }).eq('id', batchId);
      if (error) throw new Error(error.message);
    },
    onSuccess: async () => {
      toast.success('Updated canonical batch status.');
      await queryClient.invalidateQueries({ queryKey: ['live-training-batches'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const createScheduleMutation = useMutation({
    mutationFn: async () => {
      const client = getSupabaseClient();
      if (!client || !profile || !canManageBatches) throw new Error('Administrator access required.');
      if (schedTitle.trim().length < 3) throw new Error('Enter a schedule title (at least 3 characters).');
      if (!schedDate) throw new Error('Choose a schedule date.');
      if (schedDate < todayIso()) throw new Error('The schedule date cannot be in the past.');
      if (schedBody.trim().length < 5) throw new Error('Enter schedule details or venue (at least 5 characters).');
      if (schedGroups.length === 0) throw new Error('Select at least one recipient role.');

      const instId = isSysAdmin
        ? schedInstitutionId || activeInstitutionId || campusesQuery.data?.[0]?.id || profile.institutions[0]?.institutionId || null
        : activeInstitutionId || profile.institutions[0]?.institutionId || null;

      if (!instId) throw new Error('No institution is assigned for this schedule.');

      const { targetRoles, legacyAudience } = expandAndSanitizeTargetRoles(profile.role, schedGroups);
      const { error } = await client.from('announcements').insert({
        client_draft_id: generateStableId(),
        institution_id: instId,
        author_user_id: profile.id,
        title: schedTitle.trim(),
        body: schedBody.trim(),
        audience: legacyAudience,
        target_roles: targetRoles,
        announcement_type: 'schedule',
        event_date: schedDate,
        event_time: schedTime.trim() || null,
        is_draft: false,
        published_at: new Date().toISOString(),
      });
      if (error) throw new Error(error.message);
    },
    onSuccess: async () => {
      toast.success('Schedule added to calendar.');
      setCreateOpen(false);
      setSchedTitle('');
      setSchedDate('');
      setSchedTime('');
      setSchedBody('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['scheduled-announcements'] }),
        queryClient.invalidateQueries({ queryKey: ['live-announcements'] }),
      ]);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const deleteScheduleMutation = useMutation({
    mutationFn: async (ev: ScheduledEventRow) => {
      const client = getSupabaseClient();
      if (!client || !canManageBatches) throw new Error('Administrator access required.');
      const { error } = await client.from('announcements').delete().eq('id', ev.id);
      if (error) throw new Error(error.message);
      await offlineDb.cachedAnnouncements.delete(ev.id).catch(() => undefined);
    },
    onSuccess: async () => {
      toast.success('Schedule deleted from calendar.');
      setDeletingEvent(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['scheduled-announcements'] }),
        queryClient.invalidateQueries({ queryKey: ['live-announcements'] }),
      ]);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const calendarEvents = React.useMemo(() => {
    const batchEvents =
      isOnline && liveSchedulesQuery.data !== undefined
        ? scopedLiveBatches.map((b) => {
            const c = Array.isArray(b.courses) ? b.courses[0] : b.courses;
            return {
              id: b.id,
              title: `${b.code}: ${c?.name ?? b.name} (${b.venue ?? 'TBD'})`,
              start: b.starts_at ?? undefined,
              end: b.ends_at ?? undefined,
              backgroundColor: '#0f295c',
              borderColor: '#0f295c',
            };
          })
        : scopedCachedBatches.map((s) => ({
            id: s.id,
            title: `${s.batchCode}: ${s.courseName} (${s.venue ?? 'TBD'})`,
            start: s.startsAt ?? undefined,
            end: s.endsAt ?? undefined,
            backgroundColor: '#0f295c',
            borderColor: '#0f295c',
          }));

    const annSource = scopedScheduledEvents.map((a) => {
      const theme = getAnnouncementTypeTheme(a.announcement_type);
      return {
        id: `ann-${a.id}`,
        title: `[${theme.label}] ${a.title}${a.event_time ? ` (${a.event_time})` : ''}`,
        start: a.event_date,
        backgroundColor: theme.calendarColor,
        borderColor: theme.calendarColor,
      };
    });

    return [...batchEvents, ...annSource];
  }, [isOnline, liveSchedulesQuery.data, scopedLiveBatches, scopedCachedBatches, scopedScheduledEvents]);

  const batchesList = React.useMemo<LiveScheduleRow[]>(() => {
    const rows: LiveScheduleRow[] =
      isOnline && liveSchedulesQuery.data !== undefined
        ? scopedLiveBatches
        : scopedCachedBatches.map((s) => ({
            id: s.id,
            institution_id: s.institutionId,
            course_id: '',
            code: s.batchCode,
            name: s.batchName,
            capacity: 25,
            scheduled_hours: null,
            venue: s.venue,
            status: (['upcoming', 'in_training', 'completed', 'cancelled'].includes(s.status)
              ? s.status
              : 'upcoming') as LiveScheduleRow['status'],
            starts_at: s.startsAt,
            ends_at: s.endsAt,
            next_class_at: s.nextClassAt,
            courses: { name: s.courseName, training_hours: null },
            institutions: { code: s.institutionCode },
          }));

    if (!isSysAdmin || selectedInstitutionFilter === 'all') return rows;
    return rows.filter((r) => {
      const inst = Array.isArray(r.institutions) ? r.institutions[0] : r.institutions;
      return inst?.code === selectedInstitutionFilter;
    });
  }, [isOnline, liveSchedulesQuery.data, scopedLiveBatches, scopedCachedBatches, isSysAdmin, selectedInstitutionFilter]);

  const batchesPagination = usePagination({
    totalRecords: batchesList.length,
    initialPageSize: 10,
  });
  const pagedBatches = batchesList.slice(batchesPagination.startIndex, batchesPagination.endIndex);

  const durationStats = React.useMemo(() => {
    let compliant = 0;
    let shortOrMissing = 0;
    for (const b of batchesList) {
      const course = Array.isArray(b.courses) ? b.courses[0] : b.courses;
      const reqHours = course?.training_hours ?? 0;
      const schedHours = b.scheduled_hours ?? 0;
      if (reqHours > 0 && schedHours >= reqHours) compliant += 1;
      else shortOrMissing += 1;
    }
    return { compliant, shortOrMissing, total: batchesList.length };
  }, [batchesList]);

  const ownCampusLabel = (profile?.institutions ?? []).map((i) => i.code).join(', ') || 'Assigned Institution';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-900">
            <CalendarDays className="h-6 w-6 text-teal-700" />
            {canManageBatches ? 'Scheduling & Batch Management (Admin)' : 'Schedules Calendar'}
          </h1>
          <p className="text-sm text-slate-500">
            {canManageBatches
              ? `Assigned and managed for ${isSysAdmin ? 'all institutions' : ownCampusLabel}. Create or delete calendar schedules and manage batch status.`
              : `Read-only calendar for ${ownCampusLabel}, combining training schedules and dated announcements (viewable offline).`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant={tab === 'calendar' ? 'secondary' : 'outline'} onClick={() => setTab('calendar')}>
            Calendar
          </Button>
          <Button type="button" size="sm" variant={tab === 'batches' ? 'secondary' : 'outline'} onClick={() => setTab('batches')}>
            {canManageBatches ? 'Batch Management' : 'Training Batches'}
          </Button>
          <Button type="button" size="sm" variant={tab === 'compliance' ? 'secondary' : 'outline'} onClick={() => setTab('compliance')}>
            Duration Compliance
          </Button>
          <Badge variant={isOnline ? 'success' : 'warning'}>
            {isOnline ? 'Live + Cached' : (
              <span className="inline-flex items-center gap-1">
                <CloudOff className="h-3.5 w-3.5" /> Cached Offline View
              </span>
            )}
          </Badge>
        </div>
      </div>

      {!canManageBatches && (
        <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
          <Eye className="h-4 w-4 text-slate-600" />
          Read-only Schedules View: The Registrar creates batches and Administrators manage schedules. Focal Persons, Trainers and Scholars view {ownCampusLabel} schedules and announcements here.
        </div>
      )}

      {tab === 'calendar' && (
        <div className="space-y-6">
          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
              <div>
                <CardTitle>Institutional Training Calendar</CardTitle>
                <CardDescription>
                  Training batches and scheduled institutional events for {isSysAdmin ? 'all campuses' : ownCampusLabel}.
                </CardDescription>
              </div>
              {canManageBatches && isSupabaseConfigured && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={!isOnline}
                  onClick={() => {
                    setSchedInstitutionId(
                      activeInstitutionId || profile?.institutions?.[0]?.institutionId || campusesQuery.data?.[0]?.id || '',
                    );
                    setCreateOpen(true);
                  }}
                >
                  <Plus className="h-4 w-4" /> Add Schedule
                </Button>
              )}
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded-md bg-[#0f295c] px-2.5 py-1 text-white">Training Batch</span>
                <span className="rounded-md bg-[#059669] px-2.5 py-1 text-white">General Bulletin</span>
                <span className="rounded-md bg-[#2563eb] px-2.5 py-1 text-white">Scheduled Event</span>
                <span className="rounded-md bg-[#ea580c] px-2.5 py-1 text-white">Deadline</span>
              </div>
              <FullCalendar
                plugins={[dayGridPlugin, timeGridPlugin, interactionPlugin]}
                initialView="dayGridMonth"
                headerToolbar={{
                  left: 'prev,next today',
                  center: 'title',
                  right: 'dayGridMonth,timeGridWeek',
                }}
                events={calendarEvents}
                height="auto"
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Scheduled Calendar Events ({scopedScheduledEvents.length})</CardTitle>
              <CardDescription>
                Dated schedules, sessions, and deadlines shown on the calendar above.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {scopedScheduledEvents.length === 0 ? (
                <p className="text-sm text-slate-500">No dated calendar schedules yet.</p>
              ) : (
                <div className="space-y-2.5">
                  {scopedScheduledEvents.map((ev) => {
                    const theme = getAnnouncementTypeTheme(ev.announcement_type);
                    const canDeleteThis =
                      canManageBatches &&
                      isOnline &&
                      isSupabaseConfigured &&
                      (isSysAdmin || !ev.institution_id || allowedInstitutionIds.has(ev.institution_id));
                    return (
                      <div
                        key={ev.id}
                        className={cn('flex flex-wrap items-start justify-between gap-3 rounded-lg border p-3.5 text-sm', theme.cardClass)}
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-slate-900">{ev.title}</span>
                            <span className={cn('inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold', theme.badgeClass)}>
                              {theme.label}
                            </span>
                          </div>
                          <p className="text-xs font-medium text-slate-700">
                            {ev.event_date}
                            {ev.event_time ? ` · ${ev.event_time}` : ''}
                          </p>
                          {ev.body && <p className="text-xs text-slate-600">{ev.body}</p>}
                        </div>
                        {canDeleteThis && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="shrink-0 text-red-700 hover:bg-red-50 hover:text-red-800"
                            onClick={() => setDeletingEvent(ev)}
                          >
                            <Trash2 className="h-3.5 w-3.5" /> Delete
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {tab === 'batches' && (
        <div className="space-y-4">
          {canManageBatches && (
            <p className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
              Batches are now created by the Registrar in <Link to="/batches" className="font-semibold text-teal-700 underline">Batch Management</Link>, where each batch gets its school year, number and code.
            </p>
          )}

          <Card>
            <CardHeader>
              <CardTitle>Active Batches ({batchesList.length})</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              {batchesList.length === 0 ? (
                <p className="text-sm text-slate-500">
                  {isSupabaseConfigured ? 'No active batches found.' : 'Connect Supabase to view and manage scheduled training batches.'}
                </p>
              ) : (
                <>
                  <div className="space-y-2">
                    {pagedBatches.map((b) => (
                      <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm">
                        <div>
                          <p className="font-medium text-slate-900">
                            {b.code} — {b.name}
                          </p>
                          <p className="text-xs text-slate-500">
                            {b.venue ?? 'Venue TBD'} • Cap {b.capacity} • {b.starts_at ?? 'TBD'} -&gt; {b.ends_at ?? 'TBD'}
                          </p>
                        </div>
                        {canManageBatches ? (
                          <select
                            aria-label={`Status for ${b.code}`}
                            value={b.status}
                            onChange={(e) => updateBatchStatusMutation.mutate({ batchId: b.id, nextStatus: e.target.value as LiveScheduleRow['status'] })}
                            className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                          >
                            <option value="upcoming">upcoming</option>
                            <option value="in_training">in_training</option>
                            <option value="completed">completed</option>
                            <option value="cancelled">cancelled</option>
                          </select>
                        ) : (
                          <Badge variant="secondary">{b.status}</Badge>
                        )}
                      </div>
                    ))}
                  </div>

                  <div className="mt-4 border-t border-slate-100 pt-4">
                    <Pagination
                      currentPage={batchesPagination.currentPage}
                      totalPages={batchesPagination.totalPages}
                      totalRecords={batchesList.length}
                      pageSize={batchesPagination.pageSize}
                      onPageChange={batchesPagination.goToPage}
                      onPageSizeChange={batchesPagination.setPageSize}
                    />
                  </div>
                </>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {tab === 'compliance' && (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle>Training Duration Compliance (Institution-Scoped)</CardTitle>
              <CardDescription>
                Shows compliance counts scoped strictly to {isSysAdmin ? 'your selected institution filter' : ownCampusLabel}.
              </CardDescription>
            </div>
            {isSysAdmin ? (
              <select
                aria-label="Filter institution"
                value={selectedInstitutionFilter}
                onChange={(e) => setSelectedInstitutionFilter(e.target.value)}
                className="h-9 rounded-lg border border-slate-300 bg-white px-3 text-sm"
              >
                <option value="all">All Institutions</option>
                {(campusesQuery.data && campusesQuery.data.length > 0
                  ? campusesQuery.data
                  : [
                      { id: 'bst', code: 'BST', name: 'Balli School of Technology' },
                      { id: 'mif', code: 'MIF', name: 'Mamburao Integrated Farm' },
                    ]
                ).map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code} Only
                  </option>
                ))}
              </select>
            ) : (
              <Badge variant="secondary">{ownCampusLabel} Only</Badge>
            )}
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-lg border border-slate-200 p-3">
                <p className="text-xs text-slate-500">Filtered Batches</p>
                <p className="text-xl font-bold text-slate-900">{durationStats.total}</p>
              </div>
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-3">
                <p className="text-xs text-emerald-700">Meets Curriculum Hours</p>
                <p className="text-xl font-bold text-emerald-900">{durationStats.compliant}</p>
              </div>
              <div className="rounded-lg border border-amber-200 bg-amber-50/40 p-3">
                <p className="text-xs text-amber-700">Needs Hours Review</p>
                <p className="text-xl font-bold text-amber-900">{durationStats.shortOrMissing}</p>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      <AppDialog
        open={createOpen}
        onOpenChange={(open) => !createScheduleMutation.isPending && setCreateOpen(open)}
        title="Add Calendar Schedule"
        description="Create an event or training session viewable on the Schedules Calendar."
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={createScheduleMutation.isPending}>
              Cancel
            </Button>
            <Button type="button" variant="secondary" onClick={() => createScheduleMutation.mutate()} disabled={createScheduleMutation.isPending}>
              {createScheduleMutation.isPending ? 'Saving…' : 'Save Schedule'}
            </Button>
          </>
        }
      >
        <div className="space-y-3.5">
          {isSysAdmin && campusesQuery.data && campusesQuery.data.length > 0 && (
            <div className="space-y-1">
              <Label htmlFor="sched_inst">Institution</Label>
              <select
                id="sched_inst"
                value={schedInstitutionId}
                onChange={(e) => setSchedInstitutionId(e.target.value)}
                className="flex h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm"
              >
                {campusesQuery.data.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {inst.code} — {inst.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="sched_title">Schedule Title</Label>
            <Input
              id="sched_title"
              value={schedTitle}
              onChange={(e) => setSchedTitle(e.target.value)}
              placeholder="e.g., National Assessment Orientation"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="sched_date">Date</Label>
              <Input
                id="sched_date"
                type="date"
                min={todayIso()}
                value={schedDate}
                onChange={(e) => setSchedDate(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sched_time">Time (optional)</Label>
              <Input
                id="sched_time"
                value={schedTime}
                onChange={(e) => setSchedTime(e.target.value)}
                placeholder="e.g., 08:00 AM - 12:00 PM"
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Visible To (Recipient Roles)</Label>
            <div className="flex flex-wrap gap-2">
              {allowedTargetOptions.map((opt) => (
                <label
                  key={opt.id}
                  className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50"
                >
                  <input
                    type="checkbox"
                    checked={schedGroups.includes(opt.id)}
                    onChange={() =>
                      setSchedGroups((prev) =>
                        prev.includes(opt.id) ? prev.filter((g) => g !== opt.id) : [...prev, opt.id],
                      )
                    }
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="sched_body">Venue / Details</Label>
            <textarea
              id="sched_body"
              rows={3}
              value={schedBody}
              onChange={(e) => setSchedBody(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white p-3 text-sm focus-visible:ring-2 focus-visible:ring-teal-600 focus-visible:outline-none"
              placeholder="Room, trainer, or instructions for participants..."
            />
          </div>
        </div>
      </AppDialog>

      <AppDialog
        open={Boolean(deletingEvent)}
        onOpenChange={(open) => !deleteScheduleMutation.isPending && !open && setDeletingEvent(null)}
        title="Delete this schedule?"
        description={deletingEvent ? `"${deletingEvent.title}" (${deletingEvent.event_date}) will be removed from the calendar.` : undefined}
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setDeletingEvent(null)} disabled={deleteScheduleMutation.isPending}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteScheduleMutation.isPending}
              onClick={() => deletingEvent && deleteScheduleMutation.mutate(deletingEvent)}
            >
              {deleteScheduleMutation.isPending ? 'Deleting…' : 'Delete Schedule'}
            </Button>
          </>
        }
      />
    </div>
  );
}
