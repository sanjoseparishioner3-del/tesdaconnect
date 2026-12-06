import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLiveQuery } from 'dexie-react-hooks';
import { CalendarDays, CloudOff, Download, Eye, Megaphone, Paperclip, Pencil, Send, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { AppDialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Pagination, usePagination } from '@/components/ui/pagination';
import {
  canRolePublishAnnouncements,
  expandAndSanitizeTargetRoles,
  formatTargetRolesSummary,
  getAllowedAnnouncementTargetsForRole,
  getAnnouncementTypeTheme,
  isUserAllowedToViewAnnouncement,
  targetRolesToSelectableGroups,
  type AnnouncementType,
  type SelectableTargetGroup,
} from '@/lib/announcements/audienceRules';
import { offlineDb } from '@/lib/db/dexie';
import { isSupabaseConfigured } from '@/lib/env';
import { processStaffUploadQueue, saveStaffUpload } from '@/lib/documents/staffUploadQueue';
import { getSupabaseClient } from '@/lib/supabase';
import { refreshReactiveQueueCounts } from '@/lib/sync/connectivityMonitor';
import { isNetworkOrServerOutage } from '@/features/auth/authErrors';
import { enqueueAnnouncementForPublish, listPendingAnnouncementPublishes } from '@/lib/announcements/offlinePublish';
import { generateStableId } from '@/lib/sync/syncEngine';
import { cn, formatShortDateTime } from '@/lib/utils';
import { useAuthStore } from '@/stores/authStore';
import { useConnectivityStore } from '@/stores/connectivityStore';

interface LiveAnnouncementRow {
  id: string;
  institution_id: string | null;
  author_user_id: string | null;
  title: string;
  body: string;
  audience: string;
  target_roles?: string[];
  announcement_type?: string;
  event_date?: string | null;
  event_time?: string | null;
  is_draft: boolean;
  published_at: string | null;
  attachment_path: string | null;
  attachment_name: string | null;
  training_batch_id: string | null;
  training_batches?: { code: string } | null;
}

interface BulletinView {
  id: string;
  institutionId: string | null;
  authorUserId: string | null;
  title: string;
  body: string;
  audience: string;
  targetRoles: string[];
  trainingBatchId: string | null;
  audienceLabel: string;
  announcementType: string;
  eventDate: string | null;
  eventTime: string | null;
  isDraft: boolean;
  attachmentPath: string | null;
  attachmentName: string | null;
}

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

function todayIso(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** A scheduled session or deadline needs a date, and no date may be in the past. */
function scheduleDateProblem(type: string, date: string, allowExistingDate?: string | null): string | null {
  if (!date) return type === 'general' ? null : 'Choose the schedule date.';
  if (allowExistingDate && date === allowExistingDate) return null;
  if (date < todayIso()) return 'The schedule date cannot be in the past.';
  return null;
}

export function AnnouncementsPage() {
  const profile = useAuthStore((s) => s.profile);
  const institutionId = useAuthStore((s) => s.activeInstitutionId);
  const { isOnline, lastSyncedAt } = useConnectivityStore();
  const queryClient = useQueryClient();
  const userId = profile?.id ?? '';
  const isSysAdmin = profile?.role === 'system_administrator';
  const allowedInstitutionIds = React.useMemo(
    () => new Set((profile?.institutions ?? []).map((i) => i.institutionId)),
    [profile?.institutions],
  );

  const allowedTargetOptions = React.useMemo(
    () => getAllowedAnnouncementTargetsForRole(profile?.role),
    [profile?.role],
  );
  const canPublish = canRolePublishAnnouncements(profile?.role);

  const [batchId, setBatchId] = React.useState('');
  const [title, setTitle] = React.useState('');
  const [body, setBody] = React.useState('');
  const [selectedGroups, setSelectedGroups] = React.useState<SelectableTargetGroup[]>(() =>
    allowedTargetOptions.map((o) => o.id),
  );
  const [announcementType, setAnnouncementType] = React.useState<AnnouncementType>('general');
  const [eventDate, setEventDate] = React.useState('');
  const [eventTime, setEventTime] = React.useState('');
  const [attachmentFile, setAttachmentFile] = React.useState<File | null>(null);
  const [saving, setSaving] = React.useState(false);

  const [editing, setEditing] = React.useState<BulletinView | null>(null);
  const [editTitle, setEditTitle] = React.useState('');
  const [editBody, setEditBody] = React.useState('');
  const [editType, setEditType] = React.useState<AnnouncementType>('general');
  const [editDate, setEditDate] = React.useState('');
  const [editTime, setEditTime] = React.useState('');
  const [editGroups, setEditGroups] = React.useState<SelectableTargetGroup[]>([]);
  const [deleting, setDeleting] = React.useState<BulletinView | null>(null);

  React.useEffect(() => {
    setSelectedGroups(allowedTargetOptions.map((o) => o.id));
  }, [allowedTargetOptions]);

  const batchesQuery = useQuery({
    queryKey: ['announcement-batches', userId, isOnline],
    enabled: Boolean(userId) && canPublish,
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!isOnline || !client) {
        const saved = await offlineDb.cachedSchedules.where('userId').equals(userId).toArray();
        return saved.map((row) => ({ id: row.id.split(':').at(-1) ?? row.id, institution_id: row.institutionId, code: row.batchCode, name: row.batchName }));
      }
      const { data, error } = await client.from('training_batches')
        .select('id, institution_id, code, name').is('archived_at', null).in('status', ['upcoming', 'in_training']).order('code')
        .returns<Array<{ id: string; institution_id: string; code: string; name: string }>>();
      if (error) throw new Error(error.message);
      return data ?? [];
    },
  });
  const batchOptions = (batchesQuery.data ?? []).filter((batch) =>
    isSysAdmin || allowedInstitutionIds.has(batch.institution_id));
  const selectedBatch = batchOptions.find((batch) => batch.id === batchId);

  const liveQuery = useQuery<LiveAnnouncementRow[]>({
    queryKey: ['live-announcements', userId],
    refetchInterval: 30_000,
    enabled: isSupabaseConfigured && isOnline && Boolean(userId),
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const { data, error } = await client
        .from('announcements')
        .select('id, institution_id, author_user_id, title, body, audience, target_roles, announcement_type, event_date, event_time, is_draft, published_at, attachment_path, attachment_name, training_batch_id, training_batches(code)')
        .is('archived_at', null)
        .order('created_at', { ascending: false })
        .limit(50)
        .returns<LiveAnnouncementRow[]>();
      if (error) throw new Error(error.message);
      return data ?? [];
    },
  });

  const cachedBulletins = useLiveQuery(
    () => (userId ? offlineDb.cachedAnnouncements.where('userId').equals(userId).toArray() : []),
    [userId],
    [],
  );

  // Announcements written offline wait in the sync outbox and publish automatically on reconnect.
  const pendingAnnouncements = useLiveQuery(
    () => (userId ? listPendingAnnouncementPublishes(userId) : []),
    [userId],
    [],
  );

  // When the queue drains (published on reconnect), refresh the live bulletin list.
  const previousPendingCount = React.useRef(0);
  React.useEffect(() => {
    if (pendingAnnouncements.length < previousPendingCount.current) {
      void queryClient.invalidateQueries({ queryKey: ['live-announcements'] });
    }
    previousPendingCount.current = pendingAnnouncements.length;
  }, [pendingAnnouncements.length, queryClient]);

  function toggleTargetGroup(groupId: SelectableTargetGroup) {
    setSelectedGroups((prev) =>
      prev.includes(groupId) ? prev.filter((g) => g !== groupId) : [...prev, groupId],
    );
  }

  function toggleEditTargetGroup(groupId: SelectableTargetGroup) {
    setEditGroups((prev) =>
      prev.includes(groupId) ? prev.filter((g) => g !== groupId) : [...prev, groupId],
    );
  }

  function openEditDialog(bulletin: BulletinView) {
    setEditing(bulletin);
    setEditTitle(bulletin.title);
    setEditBody(bulletin.body);
    setEditType(
      bulletin.announcementType === 'schedule' || bulletin.announcementType === 'deadline'
        ? bulletin.announcementType
        : 'general',
    );
    setEditDate(bulletin.eventDate ?? '');
    setEditTime(bulletin.eventTime ?? '');
    const fromRoles = targetRolesToSelectableGroups(bulletin.targetRoles);
    const allowedSet = new Set(allowedTargetOptions.map((o) => o.id));
    const cleaned = fromRoles.filter((g) => allowedSet.has(g));
    setEditGroups(cleaned.length > 0 ? cleaned : allowedTargetOptions.map((o) => o.id));
  }

  function canManageBulletin(bulletin: BulletinView): boolean {
    if (!isOnline || !isSupabaseConfigured || !canPublish) return false;
    if (isSysAdmin) return true;
    if (profile?.role === 'institutional_administrator') {
      return !bulletin.institutionId || allowedInstitutionIds.has(bulletin.institutionId);
    }
    if (profile?.role === 'registrar') {
      return bulletin.authorUserId === userId;
    }
    return false;
  }

  const editMutation = useMutation({
    mutationFn: async () => {
      const client = getSupabaseClient();
      if (!client || !editing || !canManageBulletin(editing)) {
        throw new Error('You do not have permission to edit this announcement.');
      }
      if (editTitle.trim().length < 3 || editBody.trim().length < 5) {
        throw new Error('Provide a headline and announcement body.');
      }
      const dateProblem = scheduleDateProblem(editType, editDate, editing.eventDate);
      if (dateProblem) {
        throw new Error(dateProblem);
      }
      if (!editing.trainingBatchId && editGroups.length === 0) {
        throw new Error('Select at least one allowed recipient role.');
      }
      const { targetRoles, legacyAudience } = expandAndSanitizeTargetRoles(
        profile?.role,
        editing.trainingBatchId ? ['scholars'] : editGroups,
      );
      if (targetRoles.length === 0) {
        throw new Error('Target audience is empty or not permitted for your role.');
      }

      const { error } = await client
        .from('announcements')
        .update({
          title: editTitle.trim(),
          body: editBody.trim(),
          announcement_type: editType,
          event_date: editDate || null,
          event_time: editTime.trim() || null,
          audience: legacyAudience,
          target_roles: targetRoles,
        })
        .eq('id', editing.id);

      if (error) throw new Error(error.message);
    },
    onSuccess: async () => {
      toast.success('Announcement updated.');
      setEditing(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['live-announcements'] }),
        queryClient.invalidateQueries({ queryKey: ['scheduled-announcements'] }),
      ]);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const deleteMutation = useMutation({
    mutationFn: async (bulletin: BulletinView) => {
      const client = getSupabaseClient();
      if (!client || !canManageBulletin(bulletin)) {
        throw new Error('You do not have permission to delete this announcement.');
      }
      const { error } = await client.from('announcements').delete().eq('id', bulletin.id);
      if (error) throw new Error(error.message);
      if (bulletin.attachmentPath) {
        await client.storage.from('announcement-attachments').remove([bulletin.attachmentPath]).catch(() => undefined);
      }
      await offlineDb.cachedAnnouncements.delete(bulletin.id).catch(() => undefined);
    },
    onSuccess: async () => {
      toast.success('Announcement deleted.');
      setDeleting(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['live-announcements'] }),
        queryClient.invalidateQueries({ queryKey: ['scheduled-announcements'] }),
      ]);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  async function handleSaveAnnouncement(e: React.FormEvent) {
    e.preventDefault();
    if (!canPublish || !userId) return;
    if (title.trim().length < 3 || body.trim().length < 5) {
      toast.error('Provide a headline and announcement body.');
      return;
    }
    const dateProblem = scheduleDateProblem(announcementType, eventDate);
    if (dateProblem) {
      toast.error(dateProblem);
      return;
    }
    if (batchId && !selectedBatch) {
      toast.error('Select an available training batch.');
      return;
    }
    if (!selectedBatch && selectedGroups.length === 0) {
      toast.error('Select at least one allowed target role.');
      return;
    }
    if (attachmentFile && attachmentFile.size > MAX_ATTACHMENT_BYTES) {
      toast.error('Announcement attachment cannot exceed 10 MB.');
      return;
    }

    const { targetRoles, legacyAudience } = expandAndSanitizeTargetRoles(profile?.role, selectedBatch ? ['scholars'] : selectedGroups);
    if (targetRoles.length === 0) {
      toast.error('Target audience is empty or not permitted for your role.');
      return;
    }

    setSaving(true);
    try {
      const draftId = generateStableId();
      const nowIso = new Date().toISOString();
      const instId = selectedBatch?.institution_id ?? institutionId ?? profile?.institutions?.[0]?.institutionId ?? null;
      const client = getSupabaseClient();

      if (attachmentFile) {
        const prefix = instId ?? 'global';
        await saveStaffUpload({
          userId,
          kind: 'announcement',
          label: title.trim(),
          bucket: 'announcement-attachments',
          buildPath: (id, name) => `${prefix}/${userId}/${id}_${name}`,
          file: attachmentFile,
          table: 'announcements',
          lookup: { column: 'client_draft_id', value: draftId },
          buildRow: ({ storagePath, name, mime, size }) => ({
            client_draft_id: draftId,
            institution_id: instId,
            training_batch_id: selectedBatch?.id ?? null,
            author_user_id: userId,
            title: title.trim(),
            body: body.trim(),
            audience: legacyAudience,
            target_roles: targetRoles,
            announcement_type: announcementType,
            event_date: eventDate || null,
            event_time: eventTime.trim() || null,
            is_draft: false,
            published_at: '$now',
            attachment_path: storagePath,
            attachment_name: name,
            attachment_mime: mime,
            attachment_size: size,
          }),
        });
        await refreshReactiveQueueCounts(userId);
        if (isOnline) {
          toast.success('Saved. Publishing with the attachment in the background…');
          void processStaffUploadQueue(userId).then(async (sent) => {
            if (sent > 0) {
              toast.success('Announcement published with its attachment.');
              await queryClient.invalidateQueries({ queryKey: ['live-announcements'] });
            }
            await refreshReactiveQueueCounts(userId);
          });
        } else {
          toast.success('Saved on this device. It will be published with its attachment when you are back online.');
        }
      } else if (isOnline && client && isSupabaseConfigured) {
        const { error: insertErr } = await client.from('announcements').insert({
          client_draft_id: draftId,
          institution_id: instId,
          training_batch_id: selectedBatch?.id ?? null,
          author_user_id: userId,
          title: title.trim(),
          body: body.trim(),
          audience: legacyAudience,
          target_roles: targetRoles,
          announcement_type: announcementType,
          event_date: eventDate || null,
          event_time: eventTime.trim() || null,
          is_draft: false,
          published_at: nowIso,
        });
        if (insertErr) {
          if (isNetworkOrServerOutage(insertErr)) {
            await enqueueAnnouncementForPublish({
              userId,
              draftId,
              payload: {
                institution_id: instId,
                training_batch_id: selectedBatch?.id ?? null,
                title: title.trim(),
                body: body.trim(),
                audience: legacyAudience,
                target_roles: targetRoles,
                announcement_type: announcementType,
                event_date: eventDate || null,
                event_time: eventTime.trim() || null,
              },
            });
            toast.success('Connection lost: announcement queued and will publish automatically when back online.');
          } else {
            toast.error(insertErr.message);
            return;
          }
        } else {
          toast.success('Published announcement cleanly.');
        }
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['live-announcements'] }),
          queryClient.invalidateQueries({ queryKey: ['scheduled-announcements'] }),
        ]);
      } else {
        await enqueueAnnouncementForPublish({
          userId,
          draftId,
          payload: {
            institution_id: instId,
            training_batch_id: selectedBatch?.id ?? null,
            title: title.trim(),
            body: body.trim(),
            audience: legacyAudience,
            target_roles: targetRoles,
            announcement_type: announcementType,
            event_date: eventDate || null,
            event_time: eventTime.trim() || null,
          },
        });
        toast.success('Offline: announcement queued. It will be published automatically once you are back online.');
      }

      setBatchId('');
      setTitle('');
      setBody('');
      setEventDate('');
      setEventTime('');
      setAnnouncementType('general');
      setAttachmentFile(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not publish the announcement.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDownloadAttachment(path: string) {
    const client = getSupabaseClient();
    if (!client) return;
    const { data, error } = await client.storage.from('announcement-attachments').createSignedUrl(path, 120);
    if (error || !data?.signedUrl) {
      toast.error(error?.message ?? 'Unable to generate temporary download URL.');
      return;
    }
    window.open(data.signedUrl, '_blank', 'noopener,noreferrer');
  }

  const displayedBulletins: BulletinView[] = React.useMemo(() => {
    const raw: BulletinView[] =
      isOnline && liveQuery.data !== undefined
        ? liveQuery.data.map((a) => ({
            id: a.id,
            institutionId: a.institution_id,
            authorUserId: a.author_user_id,
            title: a.title,
            body: a.body,
            audience: a.audience,
            targetRoles: a.target_roles ?? [],
            trainingBatchId: a.training_batch_id,
            audienceLabel: a.training_batch_id ? a.training_batches?.code ?? 'Assigned batch' : formatTargetRolesSummary(a.target_roles, a.audience),
            announcementType: a.announcement_type ?? 'general',
            eventDate: a.event_date ?? null,
            eventTime: a.event_time ?? null,
            isDraft: a.is_draft,
            attachmentPath: a.attachment_path,
            attachmentName: a.attachment_name,
          }))
        : cachedBulletins.map((b) => ({
            id: b.id,
            institutionId: b.institutionId,
            authorUserId: null,
            title: b.title,
            body: b.body,
            audience: b.audience,
            targetRoles: b.targetRoles ?? [],
            trainingBatchId: null,
            audienceLabel: formatTargetRolesSummary(b.targetRoles, b.audience),
            announcementType: b.announcementType ?? 'general',
            eventDate: b.eventDate ?? null,
            eventTime: b.eventTime ?? null,
            isDraft: false,
            attachmentPath: null,
            attachmentName: null,
          }));

    return raw.filter((item) => {
      if (!isSysAdmin && item.institutionId && allowedInstitutionIds.size > 0 && !allowedInstitutionIds.has(item.institutionId)) {
        return false;
      }
      return isUserAllowedToViewAnnouncement({
        role: profile?.role,
        userId,
        authorUserId: item.authorUserId,
        targetRoles: item.targetRoles,
      });
    });
  }, [isOnline, liveQuery.data, cachedBulletins, isSysAdmin, allowedInstitutionIds, profile?.role, userId]);

  const bulletinsPagination = usePagination({
    totalRecords: displayedBulletins.length,
    initialPageSize: 10,
  });
  const pagedBulletins = displayedBulletins.slice(bulletinsPagination.startIndex, bulletinsPagination.endIndex);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-900 sm:text-2xl">
            <Megaphone className="h-5 w-5 text-teal-700 sm:h-6 sm:w-6" />
            Announcements
          </h1>
          <p className="hidden text-sm text-slate-500 sm:block">
            {profile?.role === 'registrar'
              ? 'Registrars may announce exclusively to Focal Persons, Trainers, and Trainees.'
              : canPublish
                ? 'Administrators may announce to Trainees, Registrar, Focal Person, and Trainer. Only checked recipient roles receive each bulletin.'
                : 'View-only campus announcements and schedule notices from Administrators and Registrars (viewable offline once synced).'}
          </p>
        </div>

        <Badge variant={isOnline ? 'success' : 'warning'}>
          {isOnline ? (
            'Online'
          ) : (
            <span className="inline-flex items-center gap-1">
              <CloudOff className="h-3.5 w-3.5" /> Offline Snapshot ({lastSyncedAt ? formatShortDateTime(lastSyncedAt) : 'Cached'})
            </span>
          )}
        </Badge>
      </div>

      {!canPublish && (
        <div className="hidden items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 md:flex">
          <Eye className="h-4 w-4 text-slate-600" />
          View-only bulletin access: you only see announcements where your role is included in the selected recipients.
        </div>
      )}

      {canPublish && (
        <Card>
          <CardHeader>
            <CardTitle>Compose Announcement</CardTitle>
            <CardDescription>
              {profile?.role === 'registrar'
                ? 'Allowed targets for Registrar: Focal Person, Trainer, and Trainees only.'
                : 'Allowed targets for Admin: Trainees, Registrar, Focal Person, and Trainer.'}{' '}
              Only checked recipient roles can see this bulletin. Add an optional Event Date to display it in the Schedules Calendar.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSaveAnnouncement} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor="ann_title">Headline</Label>
                  <Input
                    id="ann_title"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g., Assessment Orientation / Document Submission"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ann_type">Announcement Type</Label>
                  <select
                    id="ann_type"
                    value={announcementType}
                    onChange={(e) => setAnnouncementType(e.target.value as AnnouncementType)}
                    className="flex h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm"
                  >
                    <option value="general">General Bulletin (Green)</option>
                    <option value="schedule">Scheduled Session / Event (Blue)</option>
                    <option value="deadline">Requirement / Filing Deadline (Orange)</option>
                  </select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ann_event_date">
                    {announcementType === 'general' ? 'Schedule Date (optional)' : 'Schedule Date (required)'}
                  </Label>
                  <Input
                    id="ann_event_date"
                    type="date"
                    min={todayIso()}
                    required={announcementType !== 'general'}
                    value={eventDate}
                    onChange={(e) => setEventDate(e.target.value)}
                  />
                  <p className="text-xs text-slate-500">Past dates are not allowed.</p>
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="announcement-batch">Training batch</Label>
                  <select id="announcement-batch" value={batchId} onChange={(event) => setBatchId(event.target.value)}
                    className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm">
                    <option value="">Publish by role (no specific batch)</option>
                    {batchOptions.map((batch) => <option key={batch.id} value={batch.id}>{batch.code} · {batch.name}</option>)}
                  </select>
                  {batchesQuery.isError && <p role="alert" className="text-xs text-red-700">{batchesQuery.error.message}</p>}
                  {batchId ? <p className="text-xs text-slate-600">Recipients are learners enrolled in this batch.</p> : <>
                  <Label>Allowed Recipient Roles</Label>
                  <div className="flex flex-wrap gap-2">
                    {allowedTargetOptions.map((opt) => {
                      const active = selectedGroups.includes(opt.id);
                      return (
                        <label
                          key={opt.id}
                          className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50"
                        >
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={() => toggleTargetGroup(opt.id)}
                          />
                          <span>{opt.label}</span>
                        </label>
                      );
                    })}
                  </div>
                  </>}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ann_event_time">Event Time (Optional)</Label>
                  <Input
                    id="ann_event_time"
                    value={eventTime}
                    onChange={(e) => setEventTime(e.target.value)}
                    placeholder="e.g., 08:30 AM - 11:30 AM"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="ann_body">Message Body</Label>
                <textarea
                  id="ann_body"
                  rows={3}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white p-3 text-sm focus-visible:ring-2 focus-visible:ring-teal-600 focus-visible:outline-none"
                  placeholder="Enter verified instructions, venue, dates, or documentary requirements..."
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="ann_attachment" className="flex items-center gap-1.5">
                  <Paperclip className="h-3.5 w-3.5" /> Optional Attachment (&lt;= 10 MB)
                </Label>
                <Input id="ann_attachment" type="file" onChange={(e) => setAttachmentFile(e.target.files?.[0] ?? null)} />
              </div>

              <Button type="submit" variant="secondary" disabled={saving}>
                <Send className="h-4 w-4" />
                {isOnline ? 'Publish Announcement' : 'Queue — Publish When Online'}
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      {pendingAnnouncements.length > 0 && (
        <Card className="border-amber-200 bg-amber-50/40">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm text-amber-900">
              Waiting to publish ({pendingAnnouncements.length})
            </CardTitle>
            <CardDescription className="text-xs text-amber-800">
              Written while offline. These are sent and published automatically as soon as this device is back online.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {pendingAnnouncements.map((d) => (
              <div key={d.mutationId} className="rounded-lg border border-amber-200 bg-white p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-medium text-slate-900">{d.title}</span>
                  <Badge variant={d.state === 'failed' ? 'destructive' : 'warning'}>
                    {d.state === 'failed' ? 'Not sent — will retry' : d.state === 'conflict' ? 'Needs review' : 'Pending'}
                  </Badge>
                </div>
                {d.lastError && d.state !== 'pending' && <p className="mt-1 text-[11px] text-red-700">{d.lastError}</p>}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle>Bulletins ({displayedBulletins.length})</CardTitle>
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium">
            <span className="rounded-full border border-emerald-300 bg-emerald-100 px-2.5 py-0.5 text-emerald-900">General Bulletin</span>
            <span className="rounded-full border border-blue-300 bg-blue-100 px-2.5 py-0.5 text-blue-900">Scheduled Event</span>
            <span className="rounded-full border border-orange-300 bg-orange-100 px-2.5 py-0.5 text-orange-900">Deadline</span>
          </div>
        </CardHeader>
        <CardContent>
          {displayedBulletins.length === 0 ? (
            <p className="py-6 text-center text-sm text-slate-500">
              No bulletins loaded yet. Online Supabase bulletins synchronize here and remain cached for offline reading.
            </p>
          ) : (
            <>
              <div className="space-y-3">
                {pagedBulletins.map((b) => {
                  const theme = getAnnouncementTypeTheme(b.announcementType);
                  const editable = canManageBulletin(b);
                  return (
                    <div key={b.id} className={cn('rounded-lg border p-4', theme.cardClass)}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="font-semibold text-slate-900">{b.title}</p>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {b.isDraft && <Badge variant="warning">Draft</Badge>}
                          {b.eventDate && (
                            <Badge variant="info">
                              <CalendarDays className="h-3 w-3" /> {b.eventDate} {b.eventTime ? `· ${b.eventTime}` : ''}
                            </Badge>
                          )}
                          <span className={cn('inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold', theme.badgeClass)}>
                            {theme.label}
                          </span>
                          <Badge variant="secondary">{b.audienceLabel}</Badge>
                        </div>
                      </div>
                      <p className="mt-1.5 text-sm text-slate-700">{b.body}</p>
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        {b.attachmentPath && isOnline && (
                          <Button type="button" size="sm" variant="outline" onClick={() => void handleDownloadAttachment(b.attachmentPath!)}>
                            <Download className="h-3.5 w-3.5" /> {b.attachmentName ?? 'Download Attachment'}
                          </Button>
                        )}
                        {editable && (
                          <>
                            <Button type="button" size="sm" variant="outline" onClick={() => openEditDialog(b)}>
                              <Pencil className="h-3.5 w-3.5" /> Edit
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="text-red-700 hover:bg-red-50 hover:text-red-800"
                              onClick={() => setDeleting(b)}
                            >
                              <Trash2 className="h-3.5 w-3.5" /> Delete
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="mt-4 border-t border-slate-100 pt-4">
                <Pagination
                  currentPage={bulletinsPagination.currentPage}
                  totalPages={bulletinsPagination.totalPages}
                  totalRecords={displayedBulletins.length}
                  pageSize={bulletinsPagination.pageSize}
                  onPageChange={bulletinsPagination.goToPage}
                  onPageSizeChange={bulletinsPagination.setPageSize}
                />
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <AppDialog
        open={Boolean(editing)}
        onOpenChange={(open) => !editMutation.isPending && !open && setEditing(null)}
        title="Edit Announcement"
        description="Update headline, announcement type, schedule, recipients, or details."
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setEditing(null)} disabled={editMutation.isPending}>
              Cancel
            </Button>
            <Button type="button" variant="secondary" onClick={() => editMutation.mutate()} disabled={editMutation.isPending}>
              {editMutation.isPending ? 'Saving…' : 'Save Changes'}
            </Button>
          </>
        }
      >
        <div className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor="edit_ann_title">Headline</Label>
            <Input id="edit_ann_title" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="edit_ann_type">Announcement Type</Label>
              <select
                id="edit_ann_type"
                value={editType}
                onChange={(e) => setEditType(e.target.value as AnnouncementType)}
                className="flex h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm"
              >
                <option value="general">General Bulletin (Green)</option>
                <option value="schedule">Scheduled Session / Event (Blue)</option>
                <option value="deadline">Requirement / Filing Deadline (Orange)</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="edit_ann_date">Schedule Date {editType === 'general' ? '(optional)' : '(required)'}</Label>
              <Input id="edit_ann_date" type="date" value={editDate} onChange={(e) => setEditDate(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="edit_ann_time">Event Time (optional)</Label>
            <Input id="edit_ann_time" value={editTime} onChange={(e) => setEditTime(e.target.value)} placeholder="e.g., 08:30 AM - 11:30 AM" />
          </div>
          {editing?.trainingBatchId ? (
            <p className="text-xs text-slate-600">Batch-scoped notice: recipients remain learners enrolled in this batch.</p>
          ) : (
            <div className="space-y-1.5">
              <Label>Allowed Recipient Roles</Label>
              <div className="flex flex-wrap gap-2">
                {allowedTargetOptions.map((opt) => (
                  <label
                    key={opt.id}
                    className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50"
                  >
                    <input
                      type="checkbox"
                      checked={editGroups.includes(opt.id)}
                      onChange={() => toggleEditTargetGroup(opt.id)}
                    />
                    <span>{opt.label}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="edit_ann_body">Message Body</Label>
            <textarea
              id="edit_ann_body"
              rows={4}
              value={editBody}
              onChange={(e) => setEditBody(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white p-3 text-sm focus-visible:ring-2 focus-visible:ring-teal-600 focus-visible:outline-none"
            />
          </div>
        </div>
      </AppDialog>

      <AppDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !deleteMutation.isPending && !open && setDeleting(null)}
        title="Delete this announcement?"
        description={deleting ? `"${deleting.title}" will be permanently removed for all recipients.` : undefined}
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setDeleting(null)} disabled={deleteMutation.isPending}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => deleting && deleteMutation.mutate(deleting)}
            >
              {deleteMutation.isPending ? 'Deleting…' : 'Delete Announcement'}
            </Button>
          </>
        }
      />
    </div>
  );
}
