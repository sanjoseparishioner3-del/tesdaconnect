type One<T> = T | T[] | null;

export interface BatchTraineeRow {
  id: string;
  institution_id?: string;
  learner_name: string;
  scholar_id: string | null;
  reference_no: string;
  training_batch_id: string | null;
  courses: One<{ name: string }>;
  training_batches: One<{ code: string; name: string; school_year: string | null; batch_number: number | null; capacity: number | null }>;
}

function first<T>(value: One<T>): T | null {
  return Array.isArray(value) ? value[0] ?? null : value;
}

/** School years that have trainees, newest first. 'none' is used for trainees not in a batch yet. */
export function schoolYearsOf(rows: BatchTraineeRow[]): string[] {
  const years = new Set<string>();
  for (const r of rows) years.add(first(r.training_batches)?.school_year ?? 'none');
  return Array.from(years).sort((a, b) => (a === 'none' ? 1 : b === 'none' ? -1 : b.localeCompare(a)));
}

export interface TraineeGroup {
  key: string;
  label: string;
  code: string | null;
  capacity: number | null;
  order: number;
  trainees: Array<{ id: string; learner_name: string; scholar_id: string | null; reference_no: string; course: string }>;
}

/** Groups the trainees of one school year into Batch 1, Batch 2, ... (by course and batch code). */
export function groupTraineesByBatch(rows: BatchTraineeRow[], year: string): TraineeGroup[] {
  const groups = new Map<string, TraineeGroup>();
  for (const r of rows) {
    const batch = first(r.training_batches);
    const rowYear = batch?.school_year ?? 'none';
    if (year && rowYear !== year) continue;
    const key = batch ? batch.code : 'unassigned';
    const group = groups.get(key) ?? {
      key,
      label: batch ? (batch.batch_number ? `Batch ${batch.batch_number}` : batch.name) : 'Not in a batch yet',
      code: batch?.code ?? null,
      capacity: batch?.capacity ?? null,
      order: batch?.batch_number ?? 99,
      trainees: [],
    };
    group.trainees.push({
      id: r.id,
      learner_name: r.learner_name,
      scholar_id: r.scholar_id,
      reference_no: r.reference_no,
      course: first(r.courses)?.name ?? 'Course',
    });
    groups.set(key, group);
  }
  return Array.from(groups.values()).sort((a, b) => a.order - b.order || (a.code ?? '').localeCompare(b.code ?? ''));
}

export function filterBatchGroups(groups: TraineeGroup[], batchKey: string): TraineeGroup[] {
  if (!batchKey || batchKey === 'all') return groups;
  return groups.filter((g) => g.key === batchKey);
}
