import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminUsersPage } from '@/features/admin/AdminOversightPages';
import { useAuthStore } from '@/stores/authStore';
import type { UserProfile } from '@/types/auth';

const rpc = vi.fn();

const rows = [
  { id: 'admin-1', email: 'admin@x.org', full_name: 'Admin One', role: 'system_administrator', account_status: 'active', last_login_at: null, created_at: '2026-11-01T00:00:00Z', archived_at: null },
  { id: 'u-2', email: 'ana@x.org', full_name: 'Ana Applicant', role: 'applicant', account_status: 'active', last_login_at: null, created_at: '2026-11-02T00:00:00Z', archived_at: null },
  { id: 'u-3', email: 'old@x.org', full_name: 'Old Scholar', role: 'scholar', account_status: 'inactive', last_login_at: null, created_at: '2026-10-01T00:00:00Z', archived_at: '2026-11-20T00:00:00Z', archive_reason: 'finished' },
];

vi.mock('@/lib/env', () => ({ isSupabaseConfigured: true }));
vi.mock('@/lib/realtime/useTableRealtime', () => ({ useTableRealtime: () => undefined }));
vi.mock('@/lib/supabase', () => ({
  getSupabaseClient: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      const result = { data: table === 'profiles' ? rows : [], error: null };
      for (const m of ['select', 'order', 'limit']) chain[m] = () => chain;
      chain.returns = () => Promise.resolve(result);
      return chain;
    },
    rpc: (...args: unknown[]) => {
      rpc(...args);
      return Promise.resolve({ data: [], error: null });
    },
  }),
}));

function profile(role: UserProfile['role']): UserProfile {
  return { id: 'admin-1', email: 'admin@x.org', fullName: 'Admin One', username: null, role, accountStatus: 'active', forcePasswordChange: false, passwordExpiresAt: null, passwordExpiryExempt: true, lastLoginAt: null, institutions: [] };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AdminUsersPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Users: archive and delete', () => {
  beforeEach(() => rpc.mockReset());

  it('lets the System Administrator archive and delete, and keeps archived accounts out of the main list', async () => {
    useAuthStore.setState({ profile: profile('system_administrator') });
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText('Ana Applicant')).toBeInTheDocument();
    expect(screen.queryByText('Old Scholar')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Archived \(1\)/ })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Archive/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /Delete/ }).length).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: /Archived \(1\)/ }));
    expect(await screen.findByText('Old Scholar')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Restore/ }));
    await waitFor(() => expect(rpc).toHaveBeenCalledWith('admin_archive_account', { p_user_id: 'u-3', p_archive: false, p_reason: null }));
  });

  it('asks before deleting and then deletes through the protected database function', async () => {
    useAuthStore.setState({ profile: profile('system_administrator') });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Ana Applicant');
    const deleteButtons = screen.getAllByRole('button', { name: /^Delete$/ });
    await user.click(deleteButtons[deleteButtons.length - 1] as HTMLElement);
    expect(await screen.findByText(/Delete this account for good/i)).toBeInTheDocument();
    expect(rpc).not.toHaveBeenCalledWith('admin_delete_account', expect.anything());
    await user.click(screen.getByRole('button', { name: /Delete account/i }));
    await waitFor(() => expect(rpc).toHaveBeenCalledWith('admin_delete_account', { p_user_id: 'u-2' }));
  });

  it('does not show archive or delete to an Institutional Administrator', async () => {
    useAuthStore.setState({ profile: profile('institutional_administrator') });
    renderPage();
    await screen.findByText('Ana Applicant');
    expect(screen.queryByRole('button', { name: /^Delete$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Archive$/ })).not.toBeInTheDocument();
  });
});
