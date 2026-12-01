import type { SyncOutboxItem } from '@/lib/db/dexie';

export type SyncTone = 'good' | 'working' | 'waiting' | 'attention' | 'offline';

export interface SyncSummaryInput {
  isOnline: boolean;
  serverReachable: boolean;
  syncStatus: string;
  waiting: number;
  needsAttention: number;
  conflicts: number;
}

export interface SyncSummary {
  tone: SyncTone;
  title: string;
  detail: string;
}

/** One plain sentence about where the person's work stands. Order matters: the most important thing first. */
export function describeSyncState(input: SyncSummaryInput): SyncSummary {
  if (input.syncStatus === 'reauth_required') {
    return {
      tone: 'attention',
      title: 'Sign in again to send your saved work',
      detail: 'Your work is safe on this device. Sign in once with internet and it will be sent.',
    };
  }
  if (input.conflicts > 0) {
    return {
      tone: 'attention',
      title: 'A newer version exists on the server',
      detail: 'Choose which version to keep below. Nothing is lost until you decide.',
    };
  }
  if (input.needsAttention > 0) {
    return {
      tone: 'attention',
      title: `${input.needsAttention} item${input.needsAttention === 1 ? '' : 's'} could not be sent`,
      detail: 'Read the reason below. You can try again or remove the item.',
    };
  }
  if (!input.isOnline || !input.serverReachable) {
    return input.waiting > 0
      ? {
          tone: 'offline',
          title: `Offline. ${input.waiting} item${input.waiting === 1 ? ' is' : 's are'} saved on this phone`,
          detail: 'They will be sent automatically when your internet is back.',
        }
      : {
          tone: 'offline',
          title: 'You are offline',
          detail: 'You can keep working. Your changes are saved on this phone and sent when the internet is back.',
        };
  }
  if (input.syncStatus === 'syncing') {
    return { tone: 'working', title: 'Sending your saved work...', detail: 'Please keep this page open for a moment.' };
  }
  if (input.waiting > 0) {
    return {
      tone: 'waiting',
      title: `${input.waiting} item${input.waiting === 1 ? ' is' : 's are'} waiting to be sent`,
      detail: 'Tap Send now, or wait. It will also send by itself.',
    };
  }
  return { tone: 'good', title: 'Everything is saved and up to date', detail: 'Nothing is waiting to be sent.' };
}

const ENTITY_LABEL: Record<SyncOutboxItem['entityType'], string> = {
  trainee_intake: 'Registration form',
  trainee_profile: 'Your profile details',
  announcement_draft: 'Announcement',
  announcement_read: 'Announcement read mark',
  competency_progress: 'Task result',
};

export function friendlyEntityName(entityType: SyncOutboxItem['entityType'], operation: SyncOutboxItem['operation']): string {
  const base = ENTITY_LABEL[entityType] ?? 'Saved change';
  if (entityType === 'trainee_intake') return operation === 'submit' ? 'Registration form (submitted)' : 'Registration form (draft)';
  return base;
}

/** Plain-English reason for an item that failed. Technical tags are removed. */
export function friendlyFailure(lastError: string | null): string | null {
  if (!lastError) return null;
  const text = lastError.replace(/^\[[A-Z_]+\]\s*/, '').trim();
  if (/enrollment is closed|slots|quota|batch.*full|intake/i.test(text)) return text;
  if (/duplicate|same full name/i.test(text)) return text;
  if (/network|fetch|timeout|unreachable|offline/i.test(text)) return 'The internet was not stable. It will try again.';
  if (/permission|forbidden|not allowed/i.test(lastError)) return 'This change is not allowed for your account.';
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

export type ItemState = 'sending' | 'waiting' | 'retrying' | 'needs_attention' | 'conflict';

export function itemState(item: Pick<SyncOutboxItem, 'status' | 'lastError' | 'retryCount'>): ItemState {
  if (item.status === 'syncing') return 'sending';
  if (item.status === 'conflict') return 'conflict';
  if (item.status === 'failed') {
    const permanent = item.lastError?.startsWith('[PERMISSION_REVOKED]') || item.lastError?.startsWith('[VALIDATION_REJECTED]');
    return permanent ? 'needs_attention' : 'retrying';
  }
  return 'waiting';
}

export const ITEM_STATE_LABEL: Record<ItemState, string> = {
  sending: 'Sending',
  waiting: 'Waiting',
  retrying: 'Will try again',
  needs_attention: 'Needs your attention',
  conflict: 'Choose a version',
};

/** Items that cannot go through without the person doing something. */
export function countNeedsAttention(items: Array<Pick<SyncOutboxItem, 'status' | 'lastError' | 'retryCount'>>): number {
  return items.filter((i) => itemState(i) === 'needs_attention').length;
}

export function countWaiting(items: Array<Pick<SyncOutboxItem, 'status' | 'lastError' | 'retryCount'>>, queuedDocs: number): number {
  return items.filter((i) => ['waiting', 'sending', 'retrying'].includes(itemState(i))).length + queuedDocs;
}
