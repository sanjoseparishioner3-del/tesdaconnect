import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { ScholarSyncView, type ScholarSyncViewProps } from '@/features/sync/ScholarSyncView';
import { countNeedsAttention, countWaiting, describeSyncState, friendlyEntityName, friendlyFailure, itemState } from '@/features/sync/syncSummary';
import type { SyncOutboxItem } from '@/lib/db/dexie';

vi.mock('@/components/sync/DeviceStatusCard', () => ({ DeviceStatusCard: () => <div>device card</div> }));

const item = (over: Partial<SyncOutboxItem> = {}): SyncOutboxItem => ({
  mutationId: 'm1',
  userId: 'u1',
  entityType: 'trainee_intake',
  entityId: 'e1',
  operation: 'submit',
  payload: {},
  baseVersion: null,
  status: 'pending',
  retryCount: 0,
  nextAttemptAt: '2026-12-01T00:00:00Z',
  lastError: null,
  createdAt: '2026-12-01T00:00:00Z',
  ...over,
});

const base: ScholarSyncViewProps = {
  userId: 'u1',
  isOnline: true,
  serverReachable: true,
  syncStatus: 'idle',
  lastSyncedAt: null,
  storageWarning: null,
  outboxItems: [],
  queuedDocs: [],
  openConflicts: [],
  history: [],
  onSyncNow: vi.fn(),
  onDiscard: vi.fn(),
  onResolve: vi.fn(),
  onPurge: vi.fn(),
  onReauth: vi.fn(),
};

describe('sync status in plain English', () => {
  const idle = { isOnline: true, serverReachable: true, syncStatus: 'idle', waiting: 0, needsAttention: 0, conflicts: 0 };

  it('says everything is saved when nothing waits', () => {
    expect(describeSyncState(idle)).toMatchObject({ tone: 'good', title: 'Everything is saved and up to date' });
  });

  it('reassures an offline person that their work is saved on the phone', () => {
    expect(describeSyncState({ ...idle, isOnline: false })).toMatchObject({ tone: 'offline', title: 'You are offline' });
    expect(describeSyncState({ ...idle, isOnline: false, waiting: 2 }).title).toBe('Offline. 2 items are saved on this phone');
    expect(describeSyncState({ ...idle, isOnline: false, waiting: 1 }).title).toBe('Offline. 1 item is saved on this phone');
  });

  it('counts waiting items and asks to send', () => {
    expect(describeSyncState({ ...idle, waiting: 3 })).toMatchObject({ tone: 'waiting', title: '3 items are waiting to be sent' });
  });

  it('puts things that need the person first: sign in, conflict, failure', () => {
    expect(describeSyncState({ ...idle, syncStatus: 'reauth_required', waiting: 2 }).tone).toBe('attention');
    expect(describeSyncState({ ...idle, conflicts: 1, waiting: 2 }).title).toMatch(/newer version/);
    expect(describeSyncState({ ...idle, needsAttention: 2 }).title).toBe('2 items could not be sent');
  });

  it('names items the way a person would', () => {
    expect(friendlyEntityName('trainee_intake', 'submit')).toBe('Registration form (submitted)');
    expect(friendlyEntityName('trainee_intake', 'upsert')).toBe('Registration form (draft)');
  });

  it('keeps the server reason but removes technical tags', () => {
    expect(friendlyFailure('[VALIDATION_REJECTED] Enrollment for X is full. All 30 slots are taken.')).toBe('Enrollment for X is full. All 30 slots are taken.');
    expect(friendlyFailure('Failed to fetch')).toMatch(/not stable/);
    expect(friendlyFailure(null)).toBeNull();
  });

  it('separates items that will retry from items that need attention', () => {
    expect(itemState(item())).toBe('waiting');
    expect(itemState(item({ status: 'failed', lastError: 'timeout' }))).toBe('retrying');
    expect(itemState(item({ status: 'failed', lastError: '[VALIDATION_REJECTED] No' }))).toBe('needs_attention');
    expect(countNeedsAttention([item({ status: 'failed', lastError: '[PERMISSION_REVOKED] no' }), item()])).toBe(1);
    expect(countWaiting([item(), item({ status: 'failed', lastError: 'timeout' })], 2)).toBe(4);
  });
});

describe('Scholar Sync Center', () => {
  it('shows one clear status and a Send now button', async () => {
    const onSyncNow = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ScholarSyncView {...base} outboxItems={[item()]} onSyncNow={onSyncNow} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('sync-hero')).toHaveTextContent('1 item is waiting to be sent');
    expect(screen.getByText('Registration form (submitted)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Send now/i }));
    expect(onSyncNow).toHaveBeenCalled();
  });

  it('cannot send while offline and says the work is safe on the phone', () => {
    render(
      <MemoryRouter>
        <ScholarSyncView {...base} isOnline={false} outboxItems={[item()]} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: /Send now/i })).toBeDisabled();
    expect(screen.getByTestId('sync-hero')).toHaveTextContent(/saved on this phone/i);
  });

  it('shows the real reason a submission was refused and lets the person remove it', async () => {
    const onDiscard = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ScholarSyncView
          {...base}
          outboxItems={[item({ status: 'failed', lastError: '[VALIDATION_REJECTED] Enrollment for January intake is full. All 30 slots are taken.' })]}
          onDiscard={onDiscard}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(/All 30 slots are taken/)).toBeInTheDocument();
    expect(screen.getByText('Needs your attention')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Remove from this phone/i }));
    expect(onDiscard).toHaveBeenCalledWith('m1');
  });

  it('asks before clearing the phone', async () => {
    const onPurge = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ScholarSyncView {...base} onPurge={onPurge} />
      </MemoryRouter>,
    );
    await user.click(screen.getByText('Advanced'));
    await user.click(screen.getByRole('button', { name: /Clear saved data on this phone/i }));
    expect(onPurge).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /Yes, clear this phone/i }));
    expect(onPurge).toHaveBeenCalledTimes(1);
  });

  it('offers to sign in again when the session needs it', async () => {
    const onReauth = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ScholarSyncView {...base} syncStatus="reauth_required" onReauth={onReauth} />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole('button', { name: /Sign in again/i }));
    expect(onReauth).toHaveBeenCalled();
  });
});
