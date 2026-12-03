import type { TraineeSummaryRow } from '@/lib/reports/exportReports';

export type ScholarFilter = 'all' | 'scholars' | 'not_scholars';

/** A scholar is a confirmed enrollment. Everything else is still an applicant. */
export function isScholarStatus(status: string): boolean {
  return status === 'confirmed';
}

export const SCHOLAR_FILTER_LABEL: Record<ScholarFilter, string> = {
  all: 'Trainees and applicants',
  scholars: 'Enrolled trainees only (confirmed)',
  not_scholars: 'Not yet enrolled',
};

export function uniqueCourses(rows: TraineeSummaryRow[]): string[] {
  return Array.from(new Set(rows.map((r) => r.courseName).filter(Boolean))).sort((a, b) => a.localeCompare(b));
}

export function filterReportRows(
  rows: TraineeSummaryRow[],
  filters: { scholar: ScholarFilter; course: string },
): TraineeSummaryRow[] {
  return rows.filter((row) => {
    if (filters.scholar === 'scholars' && !isScholarStatus(row.status)) return false;
    if (filters.scholar === 'not_scholars' && isScholarStatus(row.status)) return false;
    if (filters.course && row.courseName !== filters.course) return false;
    return true;
  });
}

export function describeFilters(filters: { scholar: ScholarFilter; course: string; institution: string }): string {
  const parts = [SCHOLAR_FILTER_LABEL[filters.scholar]];
  if (filters.course) parts.push(`Course: ${filters.course}`);
  parts.push(filters.institution === 'ALL' ? 'All authorized campuses' : `Campus: ${filters.institution}`);
  return parts.join(' · ');
}
