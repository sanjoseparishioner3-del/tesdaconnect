import { normalizeDocumentTypeKey } from './requiredDocuments';

/**
 * The 4 documents a trainee needs before the registrar can confirm enrollment.
 * The other requirements can be submitted after enrollment.
 */
export const PRIORITY_DOCUMENT_KEYS = ['registration_form', 'psa_birth_certificate', 'government_id', 'id_pictures'] as const;

export function isPriorityDocument(rawType: string): boolean {
  return (PRIORITY_DOCUMENT_KEYS as readonly string[]).includes(normalizeDocumentTypeKey(rawType));
}

export type PriorityStatus = 'Verified' | 'Uploaded' | 'Returned' | 'Missing';

export interface PriorityItem {
  key: string;
  status: PriorityStatus;
}

interface DocLike {
  document_type: string;
  status: string;
  created_at?: string | null;
}

/** Same rule as the database: the newest file of each priority document must not be returned. */
export function priorityFromDocuments(docs: DocLike[]): { ready: boolean; items: PriorityItem[] } {
  const items = PRIORITY_DOCUMENT_KEYS.map((key): PriorityItem => {
    const newest = docs
      .filter((d) => normalizeDocumentTypeKey(d.document_type) === key)
      .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0];
    if (!newest) return { key, status: 'Missing' };
    if (['approved', 'verified'].includes(newest.status)) return { key, status: 'Verified' };
    if (newest.status === 'rejected') return { key, status: 'Returned' };
    return { key, status: 'Uploaded' };
  });
  return { ready: items.every((i) => i.status === 'Verified' || i.status === 'Uploaded'), items };
}

/** Registrar can confirm a submitted or completed application once the 4 priority documents are in. */
export function canConfirmEnrollment(input: { status: string | undefined; priorityReady: boolean; quotaFull: boolean }): boolean {
  return (input.status === 'submitted' || input.status === 'verified') && input.priorityReady && !input.quotaFull;
}

/** What a trainee may do with one uploaded file. Verified files stay until the registrar returns them. */
export function fileChangeRules(file: { status: string; queuedUpload?: boolean }, isOnline: boolean) {
  if (file.queuedUpload) return { canReplace: false, canDelete: false, reason: null };
  if (['approved', 'verified'].includes(file.status)) {
    return { canReplace: false, canDelete: false, reason: 'Verified by the registrar. Ask the registrar to return it if it needs changing.' };
  }
  if (!isOnline) return { canReplace: false, canDelete: false, reason: 'Connect to the internet to replace or delete this file.' };
  return { canReplace: true, canDelete: true, reason: null };
}
