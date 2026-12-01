import { describe, expect, it } from 'vitest';
import { changedFields, describeLogEvent, matchesLogFilter } from '@/features/admin/logLabels';

describe('activity log wording', () => {
  it('names account events in plain English', () => {
    expect(describeLogEvent('account.created')).toEqual({ category: 'accounts', label: 'Account created' });
    expect(describeLogEvent('account.email_verified')).toEqual({ category: 'accounts', label: 'Email verified' });
  });

  it('turns activity events into a sentence with the right group', () => {
    expect(describeLogEvent('activity.enrollment_applications.update')).toEqual({ category: 'enrollment', label: 'Enrollment changed' });
    expect(describeLogEvent('activity.learner_documents.insert')).toEqual({ category: 'documents', label: 'Learner document created' });
    expect(describeLogEvent('activity.training_batches.delete')).toEqual({ category: 'batches', label: 'Training batch removed' });
    expect(describeLogEvent('activity.profiles.insert')).toEqual({ category: 'accounts', label: 'Account created' });
    expect(describeLogEvent('activity.competency_progress.update').category).toBe('progress');
    expect(describeLogEvent('activity.announcements.insert').category).toBe('announcements');
  });

  it('names enrollment decisions, period events and sign-ins', () => {
    expect(describeLogEvent('enrollment_verified').label).toBe('Registration verified');
    expect(describeLogEvent('enrollment_confirmed').label).toBe('Scholar confirmed');
    expect(describeLogEvent('intake_period.auto_locked')).toMatchObject({ category: 'batches', label: 'Enrollment period auto locked' });
    expect(describeLogEvent('institution.created')).toMatchObject({ category: 'batches', label: 'Campus created' });
    expect(describeLogEvent('auth_login_succeeded')).toMatchObject({ category: 'signins', label: 'Login succeeded' });
  });

  it('never leaves a raw technical name for unknown events', () => {
    expect(describeLogEvent('activity.some_new_table.insert')).toEqual({ category: 'other', label: 'some new table created' });
    expect(describeLogEvent('something.odd_happened')).toEqual({ category: 'other', label: 'Something odd happened' });
  });

  it('lists which fields changed', () => {
    expect(changedFields({ changed_fields: ['application_status', 'remarks'] })).toEqual(['application status', 'remarks']);
    expect(changedFields(null)).toEqual([]);
    expect(changedFields({ changed_fields: 'nope' })).toEqual([]);
  });

  it('filters by kind and by a word, including the name of who did it', () => {
    const log = { event: 'enrollment_confirmed', description: 'Enrollment TC-2026-1: confirmed', actor_user_id: 'u1' };
    expect(matchesLogFilter(log, { category: 'all', search: '' }, 'Ana Registrar')).toBe(true);
    expect(matchesLogFilter(log, { category: 'enrollment', search: '' }, 'Ana Registrar')).toBe(true);
    expect(matchesLogFilter(log, { category: 'documents', search: '' }, 'Ana Registrar')).toBe(false);
    expect(matchesLogFilter(log, { category: 'all', search: 'ana reg' }, 'Ana Registrar')).toBe(true);
    expect(matchesLogFilter(log, { category: 'all', search: 'zzz' }, 'Ana Registrar')).toBe(false);
  });
});
