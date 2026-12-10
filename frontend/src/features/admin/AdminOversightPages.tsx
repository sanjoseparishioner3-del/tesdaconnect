import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, Archive, ArchiveRestore, Download, ShieldAlert, Trash2, UserCog } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { AppDialog } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Pagination, usePagination } from '@/components/ui/pagination';
import { offlineDb } from '@/lib/db/dexie';
import { isSupabaseConfigured } from '@/lib/env';
import { changedFields, describeLogEvent, LOG_CATEGORY_LABEL, matchesLogFilter, type LogCategory } from './logLabels';
import { useTableRealtime } from '@/lib/realtime/useTableRealtime';
import { getSupabaseClient } from '@/lib/supabase';
import { formatShortDateTime, sanitizeCsvCell } from '@/lib/utils';
import { useAuthStore } from '@/stores/authStore';
import { useConnectivityStore } from '@/stores/connectivityStore';
import { ASSIGNABLE_ROLES, ROLE_LABELS, type AppRole } from '@/types/auth';

interface AdminUserRow {
  id: string;
  email: string;
  full_name: string;
  role: string;
  account_status: 'active' | 'inactive' | 'pending_approval';
  last_login_at: string | null;
  course_archived?: boolean;
  created_at?: string | null;
  /** True when the email is verified. Null when unknown. */
  email_verified?: boolean | null;
  /** The account exists in Supabase but has no profile yet (the person has not verified their email). */
  waiting_for_profile?: boolean;
  source?: string | null;
  archived_at?: string | null;
  archive_reason?: string | null;
}

interface AccountDirectoryRow {
  user_id: string;
  email: string;
  full_name: string | null;
  source: string;
  created_at: string;
  verified_at: string | null;
  last_sign_in_at: string | null;
}

interface AuditLogRow {
  id: string;
  event: string;
  description: string;
  created_at: string;
  actor_user_id: string | null;
  metadata?: unknown;
}

export function AdminUsersPage() {
  const profile = useAuthStore((s) => s.profile);
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = React.useState<'all' | 'pending_approval' | 'waiting' | 'active' | 'inactive' | 'archived' | 'account_archive'>('all');
  const [deleteTarget, setDeleteTarget] = React.useState<AdminUserRow | null>(null);
  const [archiveTarget, setArchiveTarget] = React.useState<AdminUserRow | null>(null);
  const [archiveReason, setArchiveReason] = React.useState('');
  const isSysAdmin = profile?.role === 'system_administrator';

  const usersQuery = useQuery<AdminUserRow[]>({
    queryKey: ['admin-users', profile?.id],
    enabled: isSupabaseConfigured && Boolean(profile?.id),
    // Live updates arrive through Realtime; this timer is the safety net if the connection drops.
    refetchInterval: 20_000,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      let result = await client
        .from('profiles')
        .select('id, email, full_name, role, account_status, last_login_at, created_at, archived_at, archive_reason')
        .order('created_at', { ascending: false })
        .limit(200)
        .returns<AdminUserRow[]>();
      if (result.error) {
        // The archive columns are added by a database update; fall back if it has not been applied yet.
        result = await client
          .from('profiles')
          .select('id, email, full_name, role, account_status, last_login_at, created_at')
          .order('created_at', { ascending: false })
          .limit(200)
          .returns<AdminUserRow[]>();
      }
      if (result.error) throw new Error(result.error.message);
      let users = result.data ?? [];

      // Every account that exists in Supabase, including people who have not verified their email yet.
      // Only the System Administrator can read this list; for anyone else it is simply empty.
      const directory = await client
        .from('account_directory')
        .select('user_id, email, full_name, source, created_at, verified_at, last_sign_in_at')
        .order('created_at', { ascending: false })
        .limit(300)
        .returns<AccountDirectoryRow[]>();
      if (!directory.error && directory.data) {
        const byId = new Map(directory.data.map((d) => [d.user_id, d]));
        users = users.map((u) => {
          const d = byId.get(u.id);
          return d ? { ...u, email_verified: Boolean(d.verified_at), source: d.source, last_login_at: u.last_login_at ?? d.last_sign_in_at } : u;
        });
        const haveProfile = new Set(users.map((u) => u.id));
        for (const d of directory.data) {
          if (haveProfile.has(d.user_id)) continue;
          users.push({
            id: d.user_id,
            email: d.email,
            full_name: d.full_name ?? d.email.split('@')[0] ?? d.email,
            role: 'applicant',
            account_status: 'pending_approval',
            last_login_at: d.last_sign_in_at,
            created_at: d.created_at,
            email_verified: Boolean(d.verified_at),
            waiting_for_profile: true,
            source: d.source,
          });
        }
        users.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
      }

      const learners = users.filter((u) => !u.waiting_for_profile && (u.role === 'scholar' || u.role === 'applicant'));
      if (learners.length === 0) return users;
      const archive = await client.rpc('get_archived_learner_accounts', { p_user_ids: learners.map((u) => u.id) });
      if (archive.error) throw new Error(archive.error.message);
      const archivedIds = new Set((archive.data as Array<{ user_id: string }> | null)?.map((r) => r.user_id));
      return users.map((u) => ({ ...u, course_archived: archivedIds.has(u.id) }));
    },
  });

  // Every new account shows up here by itself, even before the person verifies their email.
  useTableRealtime(
    'account_directory',
    (change) => {
      void queryClient.invalidateQueries({ queryKey: ['admin-users'] });
      if (change.eventType === 'INSERT' && change.new.user_id !== profile?.id) {
        const who = typeof change.new.full_name === 'string' && change.new.full_name ? change.new.full_name : (typeof change.new.email === 'string' ? change.new.email : 'A new user');
        toast.info(`New account registered: ${who}`);
      }
    },
    Boolean(profile?.id) && (profile?.role === 'system_administrator' || profile?.role === 'institutional_administrator'),
  );

  // A new account (or a changed one) shows up here by itself, without refreshing the page.
  useTableRealtime(
    'profiles',
    () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-users'] });
    },
    Boolean(profile?.id) && (profile?.role === 'system_administrator' || profile?.role === 'institutional_administrator'),
  );

  const updateUserMutation = useMutation({
    mutationFn: async (params: {
      targetUserId: string;
      role?: AppRole;
      accountStatus?: 'active' | 'inactive' | 'pending_approval';
    }) => {
      const client = getSupabaseClient();
      if (!client) throw new Error('Supabase client unavailable.');
      if (params.targetUserId === profile?.id) {
        throw new Error('Self-role or self-deactivation modifications are blocked by policy.');
      }

      const invokeRes = (await client.functions.invoke<{ ok?: boolean; error?: string }>('admin-user-management', {
        body: {
          action: 'update_role_or_status',
          targetUserId: params.targetUserId,
          role: params.role,
          accountStatus: params.accountStatus,
        },
      })) as { data: { ok?: boolean; error?: string } | null; error: { message?: string } | null };
      if (invokeRes.error) throw new Error(invokeRes.error.message ?? 'Edge Function invocation failed.');
      if (invokeRes.data?.error) throw new Error(invokeRes.data.error);
    },
    onSuccess: async () => {
      toast.success('Updated user access and recorded security audit trail.');
      await queryClient.invalidateQueries({ queryKey: ['admin-users'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const archiveMutation = useMutation({
    mutationFn: async (params: { user: AdminUserRow; archive: boolean; reason?: string }) => {
      const client = getSupabaseClient();
      if (!client) throw new Error('Supabase client unavailable.');
      const { error } = await client.rpc('admin_archive_account', {
        p_user_id: params.user.id,
        p_archive: params.archive,
        p_reason: params.reason ?? null,
      });
      if (error) throw new Error(error.message);
      return params.archive;
    },
    onSuccess: async (archived) => {
      toast.success(archived ? 'Account archived. The person can no longer sign in.' : 'Account restored.');
      setArchiveTarget(null);
      setArchiveReason('');
      await queryClient.invalidateQueries({ queryKey: ['admin-users'] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const deleteMutation = useMutation({
    mutationFn: async (user: AdminUserRow) => {
      const client = getSupabaseClient();
      if (!client) throw new Error('Supabase client unavailable.');
      const { error } = await client.rpc('admin_delete_account', { p_user_id: user.id });
      if (error) throw new Error(error.message);
    },
    onSuccess: async () => {
      toast.success('Account deleted.');
      setDeleteTarget(null);
      await queryClient.invalidateQueries({ queryKey: ['admin-users'] });
    },
    onError: (err: Error) => {
      toast.error(err.message);
      setDeleteTarget(null);
    },
  });

  const allUsers = (usersQuery.data ?? []).filter((u) => !u.archived_at);
  const archivedUsers = (usersQuery.data ?? []).filter((u) => Boolean(u.archived_at));
  const waitingCount = allUsers.filter((u) => u.waiting_for_profile && !u.email_verified).length;
  const pendingCount = allUsers.filter((u) => u.account_status === 'pending_approval' && !u.waiting_for_profile).length;
  const displayStatus = (u: AdminUserRow) =>
    u.waiting_for_profile
      ? u.email_verified ? 'verified, setting up' : 'waiting for email verification'
      : u.account_status === 'active' && u.course_archived ? 'archived' : u.account_status;
  const filteredUsers = (statusFilter === 'account_archive' ? archivedUsers : allUsers).filter((u) => statusFilter === 'all' || statusFilter === 'account_archive' || (statusFilter === 'waiting' ? Boolean(u.waiting_for_profile) : displayStatus(u) === statusFilter));
  const usersPagination = usePagination({
    totalRecords: filteredUsers.length,
    initialPageSize: 10,
  });
  const pagedUsers = filteredUsers.slice(usersPagination.startIndex, usersPagination.endIndex);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-900">
            <UserCog className="h-6 w-6 text-teal-700" /> Users, Account Requests &amp; Role Access
          </h1>
          <p className="text-sm text-slate-500">
            Registration approval queue, activation/deactivation via <code className="rounded bg-slate-100 px-1">admin-user-management</code>, and self-privilege escalation prevention.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant={statusFilter === 'all' ? 'secondary' : 'outline'} onClick={() => setStatusFilter('all')}>
            All Users ({allUsers.length})
          </Button>
          <Button type="button" size="sm" variant={statusFilter === 'waiting' ? 'secondary' : 'outline'} onClick={() => setStatusFilter('waiting')}>
            Waiting for email ({waitingCount})
          </Button>
          <Button type="button" size="sm" variant={statusFilter === 'pending_approval' ? 'secondary' : 'outline'} onClick={() => setStatusFilter('pending_approval')}>
            Account Requests ({pendingCount})
          </Button>
          <Button type="button" size="sm" variant={statusFilter === 'active' ? 'secondary' : 'outline'} onClick={() => setStatusFilter('active')}>
            Active
          </Button>
          <Button type="button" size="sm" variant={statusFilter === 'archived' ? 'secondary' : 'outline'} onClick={() => setStatusFilter('archived')}>
            Course Archive
          </Button>
          <Button type="button" size="sm" variant={statusFilter === 'account_archive' ? 'secondary' : 'outline'} onClick={() => setStatusFilter('account_archive')}>
            <Archive className="h-3.5 w-3.5" /> Archived ({archivedUsers.length})
          </Button>
          <Button type="button" size="sm" variant={statusFilter === 'inactive' ? 'secondary' : 'outline'} onClick={() => setStatusFilter('inactive')}>
            Inactive
          </Button>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Authorization Guardrails Active</CardTitle>
          <CardDescription>
            PostgreSQL trigger <code className="rounded bg-slate-100 px-1">prevent_self_privilege_escalation</code> guarantees no user can elevate or alter their own role even via direct API calls.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {usersQuery.isError && <p role="alert" className="text-sm text-red-700">{usersQuery.error.message}</p>}
          {filteredUsers.length === 0 ? (
            <p className="text-sm text-slate-600">
              {isSupabaseConfigured
                ? 'No users match the selected account status filter.'
                : 'Deactivating a staff or learner account immediately revokes active Supabase refresh sessions via ban_duration and logs an immutable audit entry.'}
            </p>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs uppercase text-slate-500">
                    <th className="py-2 pr-4">User</th>
                    <th className="py-2 pr-4">Role</th>
                    <th className="py-2 pr-4">Status</th>
                    <th className="py-2 pr-4">Registered</th>
                    <th className="py-2 pr-4">Last Login</th>
                    <th className="py-2">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pagedUsers.map((u) => {
                    const isSelf = u.id === profile?.id;
                    return (
                      <tr key={u.id}>
                        <td className="py-2.5 pr-4">
                          <p className="font-medium text-slate-900">{u.full_name}</p>
                          <p className="text-xs text-slate-500">
                            {u.email}
                            {u.email_verified === true && <span className="ml-1.5 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800">Email verified</span>}
                            {u.email_verified === false && <span className="ml-1.5 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">Email not verified</span>}
                          </p>
                        </td>
                        <td className="py-2.5 pr-4">
                          {u.waiting_for_profile ? (
                            <span className="text-xs text-slate-500">Applicant (after verification)</span>
                          ) : (
                          <select
                            aria-label={`Role for ${u.email}`}
                            disabled={isSelf || updateUserMutation.isPending}
                            value={u.role === 'focal_person' ? 'trainer' : u.role}
                            onChange={(e) =>
                              updateUserMutation.mutate({
                                targetUserId: u.id,
                                role: e.target.value as AppRole,
                              })
                            }
                            className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                          >
                            {ASSIGNABLE_ROLES.map((r) => (
                              <option key={r} value={r}>
                                {ROLE_LABELS[r]}
                              </option>
                            ))}
                          </select>
                          )}
                        </td>
                        <td className="py-2.5 pr-4">
                          <Badge variant={displayStatus(u) === 'active' ? 'success' : 'warning'} className="capitalize">{displayStatus(u).replaceAll('_', ' ')}</Badge>
                        </td>
                        <td className="py-2.5 pr-4 text-xs text-slate-500">{u.created_at ? formatShortDateTime(u.created_at) : '-'}</td>
                        <td className="py-2.5 pr-4 text-xs text-slate-500">{formatShortDateTime(u.last_login_at)}</td>
                        <td className="py-2.5">
                          {u.archived_at ? (
                            <div className="flex flex-wrap gap-1.5">
                              <span className="w-full text-[11px] text-slate-500">Archived {formatShortDateTime(u.archived_at)}{u.archive_reason ? `: ${u.archive_reason}` : ''}</span>
                              {isSysAdmin && (
                                <>
                                  <Button type="button" size="sm" variant="secondary" disabled={archiveMutation.isPending} onClick={() => archiveMutation.mutate({ user: u, archive: false })}>
                                    <ArchiveRestore className="h-3.5 w-3.5" /> Restore
                                  </Button>
                                  <Button type="button" size="sm" variant="ghost" className="text-red-700 hover:bg-red-50" onClick={() => setDeleteTarget(u)}>
                                    <Trash2 className="h-3.5 w-3.5" /> Delete
                                  </Button>
                                </>
                              )}
                            </div>
                          ) : u.waiting_for_profile ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs text-slate-400">{u.email_verified ? 'Setting up the profile' : 'Waiting for the person to open the email'}</span>
                              {isSysAdmin && (
                                <Button type="button" size="sm" variant="ghost" className="text-red-700 hover:bg-red-50" onClick={() => setDeleteTarget(u)}>
                                  <Trash2 className="h-3.5 w-3.5" /> Delete
                                </Button>
                              )}
                            </div>
                          ) : isSelf ? (
                            <span className="text-xs text-slate-400">Current Session (Protected)</span>
                          ) : (
                            <div className="flex flex-wrap gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant={u.account_status === 'active' ? 'outline' : 'secondary'}
                              disabled={updateUserMutation.isPending}
                              onClick={() =>
                                updateUserMutation.mutate({
                                  targetUserId: u.id,
                                  accountStatus: u.account_status === 'active' ? 'inactive' : 'active',
                                })
                              }
                            >
                              {u.account_status === 'active' ? 'Deactivate' : u.account_status === 'pending_approval' ? 'Approve' : 'Activate'}
                            </Button>
                            {isSysAdmin && (
                              <>
                                <Button type="button" size="sm" variant="outline" onClick={() => { setArchiveTarget(u); setArchiveReason(''); }}>
                                  <Archive className="h-3.5 w-3.5" /> Archive
                                </Button>
                                <Button type="button" size="sm" variant="ghost" className="text-red-700 hover:bg-red-50" onClick={() => setDeleteTarget(u)}>
                                  <Trash2 className="h-3.5 w-3.5" /> Delete
                                </Button>
                              </>
                            )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="mt-4 border-t border-slate-100 pt-4">
              <Pagination
                currentPage={usersPagination.currentPage}
                totalPages={usersPagination.totalPages}
                totalRecords={filteredUsers.length}
                pageSize={usersPagination.pageSize}
                onPageChange={usersPagination.goToPage}
                onPageSizeChange={usersPagination.setPageSize}
              />
            </div>
          </>
        )}
        </CardContent>
      </Card>

      <AppDialog
        open={Boolean(archiveTarget)}
        onOpenChange={(open) => !archiveMutation.isPending && !open && setArchiveTarget(null)}
        title="Archive this account?"
        description={archiveTarget ? `${archiveTarget.full_name} (${archiveTarget.email}) will not be able to sign in. All records are kept, and you can restore the account any time.` : undefined}
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setArchiveTarget(null)}>
              Cancel
            </Button>
            <Button type="button" variant="secondary" disabled={archiveMutation.isPending} onClick={() => archiveTarget && archiveMutation.mutate({ user: archiveTarget, archive: true, reason: archiveReason })}>
              {archiveMutation.isPending ? 'Archiving…' : 'Archive account'}
            </Button>
          </>
        }
      >
        <label className="block space-y-1 text-sm font-medium text-slate-800">
          Reason (optional)
          <Input value={archiveReason} onChange={(e) => setArchiveReason(e.target.value)} placeholder="For example: finished the course" className="h-11 text-base sm:h-10 sm:text-sm" />
        </label>
      </AppDialog>

      <AppDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !deleteMutation.isPending && !open && setDeleteTarget(null)}
        title="Delete this account for good?"
        description={deleteTarget ? `${deleteTarget.full_name} (${deleteTarget.email}) will be removed permanently. This cannot be undone. Accounts with enrollment records cannot be deleted; archive those instead.` : undefined}
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setDeleteTarget(null)}>
              Keep it
            </Button>
            <Button type="button" variant="destructive" disabled={deleteMutation.isPending} onClick={() => deleteTarget && deleteMutation.mutate(deleteTarget)}>
              {deleteMutation.isPending ? 'Deleting…' : 'Delete account'}
            </Button>
          </>
        }
      />
    </div>
  );
}

export { InstitutionsAdminPage } from './InstitutionsAdminPage';

export function SecurityAuditLogsPage() {
  const profile = useAuthStore((s) => s.profile);
  const { isOnline, pendingCount, conflictCount, lastSyncedAt } = useConnectivityStore();
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState<'audit' | 'activity' | 'health'>('audit');
  const [category, setCategory] = React.useState<LogCategory | 'all'>('all');
  const [search, setSearch] = React.useState('');

  // New log entries appear by themselves. The timer below is the safety net.
  useTableRealtime(
    'security_audit_logs',
    () => {
      void queryClient.invalidateQueries({ queryKey: ['security-audit-logs'] });
    },
    Boolean(profile?.id) && tab !== 'health',
  );

  const logsQuery = useQuery<AuditLogRow[]>({
    queryKey: ['security-audit-logs', profile?.id, tab],
    enabled: isSupabaseConfigured && Boolean(profile?.id) && tab !== 'health',
    refetchInterval: 20_000,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const query = client.from('security_audit_logs')
        .select('id, event, description, created_at, actor_user_id, metadata')
        .order('created_at', { ascending: false })
        .limit(500);
      if (tab === 'activity') query.like('event', 'activity.%');
      else query.not('event', 'like', 'activity.%');
      const { data, error } = await query.returns<AuditLogRow[]>();
      if (error) throw new Error(error.message);
      return data ?? [];
    },
  });

  const localCountsQuery = useQuery({
    queryKey: ['dexie-health-stats', profile?.id],
    enabled: tab === 'health',
    queryFn: async () => {
      const [drafts, outbox, conflicts, schedules, bulletins] = await Promise.all([
        offlineDb.localDrafts.count(),
        offlineDb.syncOutbox.count(),
        offlineDb.conflicts.count(),
        offlineDb.cachedSchedules.count(),
        offlineDb.cachedAnnouncements.count(),
      ]);
      return { drafts, outbox, conflicts, schedules, bulletins };
    },
  });

  const rawLogs = React.useMemo(() => logsQuery.data ?? [], [logsQuery.data]);

  // Show who did it by name instead of a long ID.
  const actorIds = React.useMemo(() => Array.from(new Set(rawLogs.map((l) => l.actor_user_id).filter((id): id is string => Boolean(id)))), [rawLogs]);
  const actorsQuery = useQuery<Record<string, string>>({
    queryKey: ['log-actor-names', actorIds.join(',')],
    enabled: isSupabaseConfigured && actorIds.length > 0,
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return {};
      const { data } = await client.from('profiles').select('id, full_name, email').in('id', actorIds.slice(0, 200)).returns<Array<{ id: string; full_name: string; email: string }>>();
      return Object.fromEntries((data ?? []).map((p) => [p.id, p.full_name || p.email]));
    },
  });
  const actorNames = React.useMemo(() => actorsQuery.data ?? {}, [actorsQuery.data]);
  const logs = React.useMemo(
    () => rawLogs.filter((l) => matchesLogFilter(l, { category, search }, l.actor_user_id ? actorNames[l.actor_user_id] : undefined)),
    [rawLogs, category, search, actorNames],
  );
  const logsPagination = usePagination({
    totalRecords: logs.length,
    initialPageSize: 10,
  });
  const pagedLogs = logs.slice(logsPagination.startIndex, logsPagination.endIndex);

  function handleExportAuditCsv() {
    const rows = logs;
    const header = ['Timestamp', 'What happened', 'Done by', 'Details'].map((c) => sanitizeCsvCell(c)).join(',');
    const body = rows.map((r) =>
      [r.created_at, describeLogEvent(r.event).label, r.actor_user_id ? (actorNames[r.actor_user_id] ?? r.actor_user_id) : 'System', r.description].map((c) => sanitizeCsvCell(c)).join(','),
    );
    const csv = `${[header, ...body].join('\n')}\n`;
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${tab === 'activity' ? 'activity-logs' : 'security-audit-logs'}-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success(`Exported ${rows.length} immutable audit log row(s).`);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-900">
            <ShieldAlert className="h-6 w-6 text-teal-700" /> Activity Log
          </h1>
          <p className="text-sm text-slate-500">
            Who did what and when. New entries appear by themselves. The log cannot be edited or deleted.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant={tab === 'audit' ? 'secondary' : 'outline'} onClick={() => setTab('audit')}>
            Security &amp; Sign-ins
          </Button>
          <Button type="button" size="sm" variant={tab === 'activity' ? 'secondary' : 'outline'} onClick={() => setTab('activity')}>
            System Activity
          </Button>
          <Button type="button" size="sm" variant={tab === 'health' ? 'secondary' : 'outline'} onClick={() => setTab('health')}>
            <Activity className="h-3.5 w-3.5" /> System &amp; Sync Health
          </Button>
          {tab !== 'health' && (
            <Button type="button" size="sm" variant="outline" onClick={handleExportAuditCsv}>
              <Download className="h-4 w-4" /> Export Logs CSV
            </Button>
          )}
        </div>
      </div>

      {tab !== 'health' && (
        <Card>
          <CardHeader>
            <CardTitle>{tab === 'activity' ? 'System Activity' : 'Security & Sign-ins'}</CardTitle>
            <CardDescription>{tab === 'activity'
              ? 'Changes to accounts, enrollment, documents, batches, and other system records.'
              : 'Security events and enrollment decisions.'}</CardDescription>
          </CardHeader>
          <CardContent className="text-sm text-slate-600">
            <div className="mb-3 flex flex-wrap gap-2">
              <select
                aria-label="Kind of activity"
                value={category}
                onChange={(e) => setCategory(e.target.value as LogCategory | 'all')}
                className="h-9 rounded-lg border border-slate-300 bg-white px-3 text-sm"
              >
                <option value="all">All kinds of activity</option>
                {(Object.keys(LOG_CATEGORY_LABEL) as LogCategory[]).map((key) => (
                  <option key={key} value={key}>
                    {LOG_CATEGORY_LABEL[key]}
                  </option>
                ))}
              </select>
              <input
                type="search"
                aria-label="Search the log"
                placeholder="Search a name, email or word"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="h-9 min-w-[220px] flex-1 rounded-lg border border-slate-300 bg-white px-3 text-sm"
              />
              <Badge variant="info">{logs.length} entr{logs.length === 1 ? 'y' : 'ies'}</Badge>
            </div>
            {logsQuery.isError ? (
              <p role="alert" className="text-red-700">{logsQuery.error.message}</p>
            ) : logs.length === 0 ? (
              <p>{logsQuery.isFetching ? 'Loading logs…' : 'No entries found.'}</p>
            ) : (
              <>
                <div className="space-y-2">
                  {pagedLogs.map((log) => {
                    const described = describeLogEvent(log.event);
                    const fields = changedFields(log.metadata);
                    return (
                      <div key={log.id} className="rounded-lg border border-slate-200 px-3 py-2 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-1 font-medium text-slate-900">
                          <span>{described.label}</span>
                          <span className="text-slate-400">{formatShortDateTime(log.created_at)}</span>
                        </div>
                        <p className="mt-1 text-slate-600">{log.description}</p>
                        {fields.length > 0 && <p className="mt-0.5 text-slate-500">Changed: {fields.join(', ')}</p>}
                        <p className="mt-1 text-slate-500">
                          By <strong className="text-slate-700">{log.actor_user_id ? (actorNames[log.actor_user_id] ?? 'Staff member') : 'System'}</strong>
                          <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px]">{LOG_CATEGORY_LABEL[described.category]}</span>
                        </p>
                      </div>
                    );
                  })}
                </div>

                <div className="mt-4 border-t border-slate-100 pt-4">
                  <Pagination
                    currentPage={logsPagination.currentPage}
                    totalPages={logsPagination.totalPages}
                    totalRecords={logs.length}
                    pageSize={logsPagination.pageSize}
                    onPageChange={logsPagination.goToPage}
                    onPageSizeChange={logsPagination.setPageSize}
                  />
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}

      {tab === 'health' && (
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Managed PostgreSQL &amp; Auth Health</CardTitle>
              <CardDescription>Replaces legacy SQLite backup health check with managed Supabase readiness.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-sm text-slate-700">
              <p>Supabase Env Configured: <strong>{isSupabaseConfigured ? 'Yes' : 'Pending (.env.local)'}</strong></p>
              <p>Network Status: <strong>{isOnline ? 'Online' : 'Offline'}</strong></p>
              <p>90-Day Staff Inactivity Auto-Lock RPC: <code className="rounded bg-slate-100 px-1">lock_inactive_staff_accounts()</code></p>
              <p>Last Successful Cache Sync: {formatShortDateTime(lastSyncedAt)}</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Client IndexedDB (Dexie) Store Health</CardTitle>
              <CardDescription>Live browser persistence counters cleared automatically upon sign-out.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-1.5 text-sm text-slate-700">
              <p>Pending Sync Mutations: <strong>{pendingCount}</strong> (Outbox records: {localCountsQuery.data?.outbox ?? 0})</p>
              <p>Open Merge Conflicts: <strong>{conflictCount}</strong> (Conflict table: {localCountsQuery.data?.conflicts ?? 0})</p>
              <p>Local Drafts: <strong>{localCountsQuery.data?.drafts ?? 0}</strong></p>
              <p>Cached Schedules / Bulletins: <strong>{localCountsQuery.data?.schedules ?? 0}</strong> / <strong>{localCountsQuery.data?.bulletins ?? 0}</strong></p>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
