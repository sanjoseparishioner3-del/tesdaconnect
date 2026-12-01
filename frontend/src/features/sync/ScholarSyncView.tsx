import React from 'react';
import { AlertTriangle, CheckCircle2, CloudOff, FileText, FileUp, Loader2, RefreshCw, Send, ShieldAlert, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DeviceStatusCard } from '@/components/sync/DeviceStatusCard';
import type { CachedDocumentRecord, SyncConflictRecord, SyncHistoryRecord, SyncOutboxItem } from '@/lib/db/dexie';
import { getDocumentLabel } from '@/lib/documents/requiredDocuments';
import { cn, formatShortDateTime } from '@/lib/utils';
import {
  countNeedsAttention,
  countWaiting,
  describeSyncState,
  friendlyEntityName,
  friendlyFailure,
  ITEM_STATE_LABEL,
  itemState,
  type SyncTone,
} from './syncSummary';

const TONE_STYLE: Record<SyncTone, { box: string; icon: string }> = {
  good: { box: 'border-emerald-200 bg-emerald-50', icon: 'bg-emerald-600 text-white' },
  working: { box: 'border-sky-200 bg-sky-50', icon: 'bg-sky-600 text-white' },
  waiting: { box: 'border-amber-200 bg-amber-50', icon: 'bg-amber-500 text-white' },
  attention: { box: 'border-red-200 bg-red-50', icon: 'bg-red-600 text-white' },
  offline: { box: 'border-slate-300 bg-slate-100', icon: 'bg-slate-600 text-white' },
};

const ITEM_CHIP: Record<string, string> = {
  sending: 'bg-sky-100 text-sky-800',
  waiting: 'bg-amber-100 text-amber-900',
  retrying: 'bg-amber-100 text-amber-900',
  needs_attention: 'bg-red-100 text-red-800',
  conflict: 'bg-red-100 text-red-800',
};

export interface ScholarSyncViewProps {
  userId: string;
  isOnline: boolean;
  serverReachable: boolean;
  syncStatus: string;
  lastSyncedAt: string | null;
  storageWarning: string | null;
  outboxItems: SyncOutboxItem[];
  queuedDocs: CachedDocumentRecord[];
  openConflicts: SyncConflictRecord[];
  history: SyncHistoryRecord[];
  onSyncNow: () => void;
  onDiscard: (mutationId: string) => void;
  onResolve: (conflict: SyncConflictRecord, decision: 'keep_local' | 'accept_server') => void;
  onPurge: () => void;
  onReauth: () => void;
}

/** A simple, phone-first Sync Center for scholars: one clear status, what is waiting, and one main button. */
export function ScholarSyncView(props: ScholarSyncViewProps) {
  const { outboxItems, queuedDocs, openConflicts, history } = props;
  const waiting = countWaiting(outboxItems, queuedDocs.length);
  const needsAttention = countNeedsAttention(outboxItems);
  const summary = describeSyncState({
    isOnline: props.isOnline,
    serverReachable: props.serverReachable,
    syncStatus: props.syncStatus,
    waiting,
    needsAttention,
    conflicts: openConflicts.length,
  });
  const tone = TONE_STYLE[summary.tone];
  const syncing = props.syncStatus === 'syncing';
  const Icon =
    summary.tone === 'good' ? CheckCircle2 : summary.tone === 'offline' ? CloudOff : summary.tone === 'attention' ? AlertTriangle : syncing ? Loader2 : Send;
  const [confirmPurge, setConfirmPurge] = React.useState(false);

  return (
    <div className="mx-auto max-w-2xl space-y-4 pb-6">
      <h1 className="text-xl font-bold text-slate-900">Sync Center</h1>

      <section aria-label="Sync status" className={cn('flex items-start gap-3 rounded-2xl border p-4', tone.box)} role="status" data-testid="sync-hero">
        <span className={cn('flex h-11 w-11 shrink-0 items-center justify-center rounded-xl', tone.icon)}>
          <Icon className={cn('h-5 w-5', syncing && 'animate-spin')} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="text-base font-bold leading-snug text-slate-900">{summary.title}</p>
          <p className="mt-0.5 text-sm text-slate-700">{summary.detail}</p>
          <p className="mt-2 text-xs text-slate-600">Last sent: {props.lastSyncedAt ? formatShortDateTime(props.lastSyncedAt) : 'not yet'}</p>
        </div>
      </section>

      {props.syncStatus === 'reauth_required' ? (
        <Button type="button" size="lg" className="h-12 w-full" onClick={props.onReauth}>
          <ShieldAlert className="h-5 w-5" /> Sign in again
        </Button>
      ) : (
        <Button type="button" size="lg" variant="secondary" className="h-12 w-full text-base" disabled={syncing || !props.isOnline} onClick={props.onSyncNow}>
          <RefreshCw className={cn('h-5 w-5', syncing && 'animate-spin')} /> {syncing ? 'Sending...' : 'Send now'}
        </Button>
      )}

      {props.storageWarning && (
        <p className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {props.storageWarning}
        </p>
      )}

      {(outboxItems.length > 0 || queuedDocs.length > 0) && (
        <section aria-label="Waiting to be sent" className="space-y-2">
          <h2 className="px-1 text-xs font-bold uppercase tracking-wider text-slate-500">Saved on this phone</h2>
          <ul className="space-y-2">
            {outboxItems.map((item) => {
              const state = itemState(item);
              const reason = friendlyFailure(item.lastError);
              return (
                <li key={item.mutationId} className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <FileText className="mt-0.5 h-4 w-4 shrink-0 text-teal-700" aria-hidden="true" />
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-slate-900">{friendlyEntityName(item.entityType, item.operation)}</p>
                        <p className="text-xs text-slate-500">Saved {formatShortDateTime(item.createdAt)}</p>
                      </div>
                    </div>
                    <span className={cn('shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold', ITEM_CHIP[state])}>{ITEM_STATE_LABEL[state]}</span>
                  </div>
                  {reason && state !== 'waiting' && <p className="mt-2 rounded-lg bg-red-50 p-2 text-xs text-red-800">{reason}</p>}
                  {(state === 'needs_attention' || state === 'retrying') && (
                    <div className="mt-2 flex justify-end">
                      <Button type="button" size="sm" variant="ghost" className="text-red-700 hover:bg-red-50" onClick={() => props.onDiscard(item.mutationId)}>
                        <Trash2 className="h-3.5 w-3.5" /> Remove from this phone
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
            {queuedDocs.map((doc) => (
              <li key={doc.id} className="rounded-2xl border border-teal-200 bg-teal-50/40 p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <FileUp className="mt-0.5 h-4 w-4 shrink-0 text-teal-700" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-slate-900">{doc.originalName}</p>
                      <p className="text-xs text-slate-600">{getDocumentLabel(doc.documentType)}</p>
                    </div>
                  </div>
                  <span className="shrink-0 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900">Waiting</span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {openConflicts.length > 0 && (
        <section aria-label="Choose a version" className="space-y-2">
          <h2 className="px-1 text-xs font-bold uppercase tracking-wider text-slate-500">Choose which to keep</h2>
          {openConflicts.map((c) => (
            <div key={c.conflictId} className="space-y-3 rounded-2xl border border-red-200 bg-white p-3.5">
              <p className="text-sm text-slate-800">
                The server has a newer version of this record. Which one do you want to keep?
              </p>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Button type="button" variant="secondary" className="h-11" onClick={() => props.onResolve(c, 'keep_local')}>
                  Keep mine and send it
                </Button>
                <Button type="button" variant="outline" className="h-11" onClick={() => props.onResolve(c, 'accept_server')}>
                  Use the server&apos;s version
                </Button>
              </div>
            </div>
          ))}
        </section>
      )}

      {props.userId && <DeviceStatusCard userId={props.userId} />}

      <details className="rounded-2xl border border-slate-200 bg-white p-3.5">
        <summary className="cursor-pointer text-sm font-semibold text-slate-800">Recent activity</summary>
        {history.length === 0 ? (
          <p className="mt-2 text-sm text-slate-500">Nothing yet.</p>
        ) : (
          <ul className="mt-2 divide-y divide-slate-100 text-xs">
            {history.slice(0, 10).map((h) => (
              <li key={h.id ?? `${h.mutationId}-${h.timestamp}`} className="flex flex-wrap justify-between gap-1 py-1.5">
                <span className="text-slate-800">{h.outcome === 'synced' ? 'Sent' : h.outcome === 'conflict' ? 'Needs a choice' : 'Could not send'}</span>
                <span className="text-slate-500">{formatShortDateTime(h.timestamp)}</span>
              </li>
            ))}
          </ul>
        )}
      </details>

      <details className="rounded-2xl border border-slate-200 bg-white p-3.5">
        <summary className="cursor-pointer text-sm font-semibold text-slate-800">Advanced</summary>
        <div className="mt-3 space-y-2 text-sm text-slate-700">
          <p>Clear everything saved on this phone for your account. Anything still waiting to be sent will be lost.</p>
          {confirmPurge ? (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="destructive" size="sm" onClick={() => { setConfirmPurge(false); props.onPurge(); }}>
                Yes, clear this phone
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => setConfirmPurge(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button type="button" variant="outline" size="sm" onClick={() => setConfirmPurge(true)}>
              <Trash2 className="h-4 w-4" /> Clear saved data on this phone
            </Button>
          )}
        </div>
      </details>
    </div>
  );
}
