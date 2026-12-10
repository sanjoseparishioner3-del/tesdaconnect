import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { isSupabaseConfigured } from '@/lib/env';
import { CAMPUS_SCOPE_HEADER } from '@/lib/campusScope';
import { getSupabaseClient } from '@/lib/supabase';
import { useAuthStore } from '@/stores/authStore';
import { ASSIGNABLE_ROLES, ROLE_LABELS, type AppRole } from '@/types/auth';

interface AccountSummaryRow {
  id: string;
  email: string;
  full_name: string;
  role: AppRole;
  account_status: string;
}

interface UserInstitutionRow {
  user_id: string;
  institution_id: string;
  code: string;
}

/**
 * System Administrator: assign or transfer an account's Role AND Institution (e.g., BST -> MIF).
 * Institutional Administrators may only change roles within their own institution in Users & Role Access.
 */
export function MoveAccountCard({
  institutions,
  disabled,
}: {
  institutions: Array<{ id: string; code: string; name: string }>;
  disabled?: boolean;
}) {
  const profile = useAuthStore((s) => s.profile);
  const queryClient = useQueryClient();

  const [selectedUserId, setSelectedUserId] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [targetInstitutionId, setTargetInstitutionId] = React.useState('');
  const [targetRole, setTargetRole] = React.useState<AppRole>('institutional_administrator');
  const [busy, setBusy] = React.useState(false);

  const accountsQuery = useQuery<Array<AccountSummaryRow & { institutionId: string | null; institutionCode: string | null }>>({
    queryKey: ['sysadmin-move-accounts'],
    enabled: isSupabaseConfigured && !disabled && profile?.role === 'system_administrator',
    queryFn: async () => {
      const client = getSupabaseClient();
      if (!client) return [];
      const { data, error } = await client
        .from('profiles')
        .select('id, email, full_name, role, account_status')
        // Moving accounts between campuses needs every account, whatever campus is selected.
        .setHeader(CAMPUS_SCOPE_HEADER, 'off')
        .order('full_name', { ascending: true })
        .limit(300)
        .returns<AccountSummaryRow[]>();
      if (error || !data) return [];

      const userIds = data.map((u) => u.id);
      const instMap = new Map<string, UserInstitutionRow>();
      if (userIds.length > 0) {
        const instRes = await client.rpc('get_user_institutions', { p_user_ids: userIds });
        if (!instRes.error && Array.isArray(instRes.data)) {
          for (const row of instRes.data as UserInstitutionRow[]) {
            if (!instMap.has(row.user_id)) instMap.set(row.user_id, row);
          }
        }
      }

      return data
        .filter((u) => u.id !== profile?.id && u.account_status !== 'archived')
        .map((u) => {
          const inst = instMap.get(u.id);
          return {
            ...u,
            institutionId: inst?.institution_id ?? null,
            institutionCode: inst?.code ?? null,
          };
        });
    },
  });

  const accounts = React.useMemo(() => accountsQuery.data ?? [], [accountsQuery.data]);
  const chosenInstitutionId = targetInstitutionId || institutions[0]?.id || '';

  const selectedAccount = React.useMemo(() => {
    if (selectedUserId) {
      return accounts.find((a) => a.id === selectedUserId) ?? null;
    }
    const clean = email.trim().toLowerCase();
    return clean ? accounts.find((a) => a.email.toLowerCase() === clean) ?? null : null;
  }, [accounts, selectedUserId, email]);

  function handleSelectAccount(userId: string) {
    setSelectedUserId(userId);
    const matched = accounts.find((a) => a.id === userId);
    if (matched) {
      setEmail(matched.email);
      setTargetRole(matched.role);
      if (matched.institutionId) {
        setTargetInstitutionId(matched.institutionId);
      }
    }
  }

  async function assignRoleAndInstitution() {
    const client = getSupabaseClient();
    if (!client) return;

    const clean = email.trim().toLowerCase();
    let targetUser: { id: string; full_name: string; role: AppRole; institutionId: string | null } | null =
      selectedAccount
        ? {
            id: selectedAccount.id,
            full_name: selectedAccount.full_name,
            role: selectedAccount.role,
            institutionId: selectedAccount.institutionId,
          }
        : null;

    if (!targetUser) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
        toast.error('Select an account or enter its email address.');
        return;
      }
      const found = await client
        .from('profiles')
        .select('id, full_name, role')
        .setHeader(CAMPUS_SCOPE_HEADER, 'off')
        .eq('email', clean)
        .maybeSingle<{ id: string; full_name: string; role: AppRole }>();
      if (found.error || !found.data) {
        toast.error('No account with that email was found.');
        return;
      }
      targetUser = { ...found.data, institutionId: null };
    }

    if (targetUser.id === profile?.id) {
      toast.error('You cannot change your own role or institution.');
      return;
    }

    setBusy(true);
    try {
      const rpcRes = await client.rpc('admin_assign_user_role_and_institution', {
        p_user_id: targetUser.id,
        p_role: targetRole,
        p_institution_id: chosenInstitutionId || null,
      });

      if (rpcRes.error) {
        // Fallback if the new SQL migration has not yet been executed by the owner
        const missingFn = /admin_assign_user_role_and_institution|PGRST202/i.test(rpcRes.error.message);
        if (!missingFn) {
          toast.error(rpcRes.error.message);
          return;
        }
        if (chosenInstitutionId) {
          const moveRes = await client.rpc('admin_set_user_institution', {
            p_user_id: targetUser.id,
            p_institution_id: chosenInstitutionId,
          });
          if (moveRes.error) {
            toast.error(moveRes.error.message);
            return;
          }
        }
        if (targetRole !== targetUser.role) {
          const fnRes = await client.functions.invoke('admin-user-management', {
            body: {
              action: 'update_role_or_status',
              targetUserId: targetUser.id,
              role: targetRole,
            },
          });
          if (fnRes.error) {
            const errMsg =
              fnRes.error instanceof Error
                ? fnRes.error.message
                : typeof (fnRes.error as { message?: unknown }).message === 'string'
                  ? String((fnRes.error as { message?: unknown }).message)
                  : 'Unable to update account role.';
            toast.error(errMsg);
            return;
          }
        }
      }

      const inst = institutions.find((i) => i.id === chosenInstitutionId);
      toast.success(
        `${targetUser.full_name} updated to ${ROLE_LABELS[targetRole]}${inst ? ` at ${inst.code}` : ''}. They need to sign in again.`,
      );
      setSelectedUserId('');
      setEmail('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['sysadmin-move-accounts'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-users'] }),
      ]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Assign account role and institution" className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <h2 className="flex items-center gap-2 text-base font-semibold text-slate-900">
        <ArrowRightLeft className="h-4 w-4 text-teal-700" /> Assign Account Role &amp; Institution
      </h2>
      <p className="text-sm text-slate-600">
        Move any account between institutions (for example, BST Institutional Administrator to MIF) and assign its role. Only the System Administrator can change an account&apos;s institution; Institutional Administrators can only assign roles within their own institution.
      </p>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1">
          <Label htmlFor="move_account_pick">Select account</Label>
          <select
            id="move_account_pick"
            value={selectedUserId}
            onChange={(e) => handleSelectAccount(e.target.value)}
            className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-base sm:h-10 sm:text-sm"
          >
            <option value="">-- Choose an account --</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.full_name} ({a.institutionCode ?? 'No Campus'} · {ROLE_LABELS[a.role]})
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <Label htmlFor="move_email">Or enter email</Label>
          <Input
            id="move_email"
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setSelectedUserId('');
            }}
            placeholder="name@example.com"
            className="h-11 text-base sm:h-10 sm:text-sm"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="move_role">Assign Role</Label>
          <select
            id="move_role"
            value={targetRole}
            onChange={(e) => setTargetRole(e.target.value as AppRole)}
            className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-base sm:h-10 sm:text-sm"
          >
            {ASSIGNABLE_ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <Label htmlFor="move_target">Assign Institution</Label>
          <select
            id="move_target"
            value={chosenInstitutionId}
            onChange={(e) => setTargetInstitutionId(e.target.value)}
            className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-base sm:h-10 sm:text-sm"
          >
            {institutions.map((i) => (
              <option key={i.id} value={i.id}>
                {i.code} — {i.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-500">
          {selectedAccount
            ? `Current assignment: ${selectedAccount.full_name} · ${ROLE_LABELS[selectedAccount.role]} · ${selectedAccount.institutionCode ?? 'Unassigned'}`
            : 'Choose an account above or enter an email to update its role and institution.'}
        </p>
        <Button
          type="button"
          variant="secondary"
          disabled={disabled || busy || (!chosenInstitutionId && !selectedAccount && !email.trim())}
          onClick={() => void assignRoleAndInstitution()}
        >
          {busy ? 'Saving…' : 'Save Role & Institution'}
        </Button>
      </div>
    </section>
  );
}
