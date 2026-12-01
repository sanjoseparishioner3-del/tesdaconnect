import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTableRealtime } from '@/lib/realtime/useTableRealtime';

const subscribe = vi.fn();
const on = vi.fn();
const removeChannel = vi.fn();
let listener: ((payload: { eventType: string; new: unknown; old: unknown }) => void) | undefined;

vi.mock('@/lib/env', () => ({ isSupabaseConfigured: true }));
vi.mock('@/lib/supabase', () => ({
  getSupabaseClient: () => ({
    channel: () => ({
      on: (...args: unknown[]) => {
        on(...args);
        listener = args[2] as typeof listener;
        return { subscribe: () => { subscribe(); return 'channel-1'; } };
      },
    }),
    removeChannel,
  }),
}));

describe('live table updates', () => {
  beforeEach(() => {
    subscribe.mockReset();
    on.mockReset();
    removeChannel.mockReset();
    listener = undefined;
  });

  it('listens to every change of the table and passes it on', () => {
    const onChange = vi.fn();
    renderHook(() => useTableRealtime('profiles', onChange));
    expect(on).toHaveBeenCalledWith('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, expect.any(Function));
    expect(subscribe).toHaveBeenCalledTimes(1);

    listener?.({ eventType: 'INSERT', new: { id: 'u1', full_name: 'Juan' }, old: {} });
    expect(onChange).toHaveBeenCalledWith({ eventType: 'INSERT', new: { id: 'u1', full_name: 'Juan' }, old: {} });
  });

  it('stops listening when the page closes', () => {
    const { unmount } = renderHook(() => useTableRealtime('profiles', vi.fn()));
    unmount();
    expect(removeChannel).toHaveBeenCalledWith('channel-1');
  });

  it('does not listen when it is switched off (for example for a non-admin)', () => {
    renderHook(() => useTableRealtime('profiles', vi.fn(), false));
    expect(subscribe).not.toHaveBeenCalled();
  });
});
