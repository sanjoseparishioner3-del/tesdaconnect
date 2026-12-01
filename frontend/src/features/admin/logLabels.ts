export type LogCategory = 'accounts' | 'enrollment' | 'documents' | 'batches' | 'announcements' | 'progress' | 'signins' | 'other';

export const LOG_CATEGORY_LABEL: Record<LogCategory, string> = {
  accounts: 'Accounts',
  enrollment: 'Enrollment',
  documents: 'Documents',
  batches: 'Batches, courses and campuses',
  announcements: 'Announcements',
  progress: 'Progress and tasks',
  signins: 'Sign-ins and security',
  other: 'Other',
};

const TABLE_LABEL: Record<string, { label: string; category: LogCategory }> = {
  profiles: { label: 'Account', category: 'accounts' },
  institution_user: { label: 'Campus assignment', category: 'accounts' },
  institutions: { label: 'Campus', category: 'batches' },
  courses: { label: 'Course', category: 'batches' },
  intake_periods: { label: 'Enrollment period', category: 'batches' },
  intake_period_course_quotas: { label: 'Course limit', category: 'batches' },
  training_batches: { label: 'Training batch', category: 'batches' },
  batch_trainers: { label: 'Batch trainer', category: 'batches' },
  learner_profiles: { label: 'Registration details', category: 'enrollment' },
  enrollment_applications: { label: 'Enrollment', category: 'enrollment' },
  enrollment_batch_forwardings: { label: 'Batch forwarding', category: 'enrollment' },
  learner_documents: { label: 'Learner document', category: 'documents' },
  course_materials: { label: 'Learning material', category: 'documents' },
  operational_documents: { label: 'Operational document', category: 'documents' },
  outgoing_document_logs: { label: 'Outgoing document', category: 'documents' },
  announcements: { label: 'Announcement', category: 'announcements' },
  competency_units: { label: 'Chart unit', category: 'progress' },
  competency_tasks: { label: 'Chart task', category: 'progress' },
  competency_progress: { label: 'Task result', category: 'progress' },
  competency_charts: { label: 'Chart', category: 'progress' },
  offline_sync_mutations: { label: 'Offline change', category: 'other' },
};

const OPERATION_LABEL: Record<string, string> = { insert: 'created', update: 'changed', delete: 'removed' };

const ENROLLMENT_EVENT_LABEL: Record<string, string> = {
  enrollment_submitted: 'Registration submitted',
  enrollment_verified: 'Registration verified',
  enrollment_confirmed: 'Scholar confirmed',
  enrollment_returned: 'Registration returned',
  enrollment_cancelled: 'Registration cancelled by the learner',
  enrollment_completed: 'Course completed',
};

const ACCOUNT_EVENT_LABEL: Record<string, string> = {
  'account.created': 'Account created',
  'account.email_verified': 'Email verified',
};

export interface DescribedEvent {
  category: LogCategory;
  label: string;
}

/** Turns a technical event name into a short sentence a person understands. */
export function describeLogEvent(event: string): DescribedEvent {
  if (ACCOUNT_EVENT_LABEL[event]) return { category: 'accounts', label: ACCOUNT_EVENT_LABEL[event] };
  if (ENROLLMENT_EVENT_LABEL[event]) return { category: 'enrollment', label: ENROLLMENT_EVENT_LABEL[event] };

  const activity = /^activity\.([a-z_]+)\.(insert|update|delete)$/.exec(event);
  if (activity) {
    const table = TABLE_LABEL[activity[1] ?? ''];
    const operation = OPERATION_LABEL[activity[2] ?? ''] ?? 'changed';
    if (table) return { category: table.category, label: `${table.label} ${operation}` };
    return { category: 'other', label: `${(activity[1] ?? '').replace(/_/g, ' ')} ${operation}` };
  }

  if (event.startsWith('intake_period') || event.startsWith('intake_course_quota') || event.startsWith('institution.')) {
    const text = event.replace(/^intake_period\./, 'Enrollment period ').replace(/^intake_course_quota\./, 'Course limit ').replace(/^institution\./, 'Campus ').replace(/_/g, ' ');
    return { category: 'batches', label: text.charAt(0).toUpperCase() + text.slice(1) };
  }
  if (event.startsWith('auth_') || event.includes('login') || event.includes('mfa')) {
    const text = event.replace(/^auth_/, '').replace(/_/g, ' ');
    return { category: 'signins', label: text.charAt(0).toUpperCase() + text.slice(1) };
  }
  const text = event.replace(/[._]/g, ' ');
  return { category: 'other', label: text.charAt(0).toUpperCase() + text.slice(1) };
}

export function changedFields(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const fields = (metadata as { changed_fields?: unknown }).changed_fields;
  return Array.isArray(fields) ? fields.filter((f): f is string => typeof f === 'string').map((f) => f.replace(/_/g, ' ')) : [];
}

export interface LogLike {
  event: string;
  description: string;
  actor_user_id: string | null;
}

export function matchesLogFilter(
  log: LogLike,
  filters: { category: LogCategory | 'all'; search: string },
  actorName: string | undefined,
): boolean {
  const described = describeLogEvent(log.event);
  if (filters.category !== 'all' && described.category !== filters.category) return false;
  const q = filters.search.trim().toLowerCase();
  if (!q) return true;
  return [described.label, log.description, actorName ?? '', log.event].some((part) => part.toLowerCase().includes(q));
}
