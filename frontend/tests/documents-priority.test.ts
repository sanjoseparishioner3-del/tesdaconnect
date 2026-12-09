import { describe, expect, it } from 'vitest';
import {
  canConfirmEnrollment,
  fileChangeRules,
  isPriorityDocument,
  PRIORITY_DOCUMENT_KEYS,
  priorityFromDocuments,
} from '@/lib/documents/priorityDocuments';
import { TESDA_REQUIRED_DOCUMENTS } from '@/lib/documents/requiredDocuments';

const doc = (document_type: string, status: string, created_at = '2026-12-09T08:00:00Z') => ({ document_type, status, created_at });

describe('enrollment needs only the 4 priority documents', () => {
  it('lists Registration Form, PSA Birth Certificate, Valid ID and ID Picture', () => {
    expect([...PRIORITY_DOCUMENT_KEYS]).toEqual(['registration_form', 'psa_birth_certificate', 'government_id', 'id_pictures']);
    expect(isPriorityDocument('valid_id')).toBe(true);
    expect(isPriorityDocument('birth_certificate')).toBe(true);
    expect(isPriorityDocument('medical_certificate')).toBe(false);
    expect(isPriorityDocument('educational_records')).toBe(false);
  });

  it('is ready when the 4 are uploaded, even if the other 4 documents are still missing', () => {
    const result = priorityFromDocuments([
      doc('registration_form', 'pending'),
      doc('psa_birth_certificate', 'approved'),
      doc('government_id', 'pending'),
      doc('id_pictures', 'pending'),
    ]);
    expect(result.ready).toBe(true);
    expect(result.items.map((i) => i.status)).toEqual(['Uploaded', 'Verified', 'Uploaded', 'Uploaded']);
  });

  it('is not ready when one is missing or the newest file was returned', () => {
    expect(priorityFromDocuments([doc('registration_form', 'pending'), doc('psa_birth_certificate', 'pending'), doc('government_id', 'pending')]).ready).toBe(false);
    const returned = priorityFromDocuments([
      doc('registration_form', 'pending'),
      doc('psa_birth_certificate', 'pending'),
      doc('government_id', 'pending', '2026-12-01T00:00:00Z'),
      doc('government_id', 'rejected', '2026-12-05T00:00:00Z'),
      doc('id_pictures', 'pending'),
    ]);
    expect(returned.ready).toBe(false);
    expect(returned.items[2]).toEqual({ key: 'government_id', status: 'Returned' });
  });

  it('shows Confirm Enrollment for submitted or completed applications once ready and the quota has room', () => {
    expect(canConfirmEnrollment({ status: 'submitted', priorityReady: true, quotaFull: false })).toBe(true);
    expect(canConfirmEnrollment({ status: 'verified', priorityReady: true, quotaFull: false })).toBe(true);
    expect(canConfirmEnrollment({ status: 'submitted', priorityReady: false, quotaFull: false })).toBe(false);
    expect(canConfirmEnrollment({ status: 'submitted', priorityReady: true, quotaFull: true })).toBe(false);
    expect(canConfirmEnrollment({ status: 'confirmed', priorityReady: true, quotaFull: false })).toBe(false);
  });
});

describe('trainee can replace or delete an uploaded document', () => {
  it('allows Replace and Delete on a submitted or returned file while online', () => {
    expect(fileChangeRules({ status: 'pending' }, true)).toMatchObject({ canReplace: true, canDelete: true });
    expect(fileChangeRules({ status: 'rejected' }, true)).toMatchObject({ canReplace: true, canDelete: true });
  });

  it('keeps a verified file until the registrar returns it', () => {
    const rules = fileChangeRules({ status: 'approved' }, true);
    expect(rules).toMatchObject({ canReplace: false, canDelete: false });
    expect(rules.reason).toMatch(/Verified by the registrar/);
  });

  it('needs the internet to change a submitted file, and leaves unsent files to Remove', () => {
    expect(fileChangeRules({ status: 'pending' }, false)).toMatchObject({ canReplace: false, canDelete: false });
    expect(fileChangeRules({ status: 'pending', queuedUpload: true }, true)).toMatchObject({ canReplace: false, canDelete: false, reason: null });
  });

  it('tells the trainee to upload the front and back of the ID as separate files', () => {
    expect(TESDA_REQUIRED_DOCUMENTS.find((d) => d.key === 'government_id')?.description).toMatch(/front and the back as separate files/);
  });
});
