import React from 'react';
import { isSupabaseConfigured } from '@/lib/env';
import { getSupabaseClient } from '@/lib/supabase';

export interface TableChange {
  eventType: 'INSERT' | 'UPDATE' | 'DELETE';
  new: Record<string, unknown>;
  old: Record<string, unknown>;
}

/**
 * Calls `onChange` whenever a row of a table changes (live, through Supabase Realtime).
 * Row Level Security applies, so a person only hears about rows they may read.
 * It is only a speed-up: pages should also refetch on a timer in case the live connection drops.
 */
export function useTableRealtime(table: string, onChange: (change: TableChange) => void, enabled = true): void {
  const handler = React.useRef(onChange);
  React.useEffect(() => {
    handler.current = onChange;
  }, [onChange]);

  React.useEffect(() => {
    if (!enabled || !isSupabaseConfigured) return undefined;
    const client = getSupabaseClient();
    if (!client) return undefined;

    const channel = client
      .channel(`live-${table}-${Math.random().toString(36).slice(2, 8)}`)
      .on('postgres_changes', { event: '*', schema: 'public', table }, (payload) => {
        handler.current({
          eventType: payload.eventType,
          new: payload.new,
          old: payload.old,
        });
      })
      .subscribe();

    return () => {
      void client.removeChannel(channel);
    };
  }, [table, enabled]);
}
