import { describe, expect, it } from 'vitest';
import type { ReportMetadata, TraineeSummaryRow } from '@/lib/reports/exportReports';
import { buildPrintableReportHtml, escapeHtml } from '@/lib/reports/printReport';
import { describeFilters, filterReportRows, isScholarStatus, uniqueCourses } from '@/lib/reports/reportFilters';

const row = (over: Partial<TraineeSummaryRow>): TraineeSummaryRow => ({
  referenceNo: 'TC-2026-AAAA',
  scholarId: null,
  uliNumber: null,
  fullName: 'Juan Dela Cruz',
  courseName: 'Organic Agriculture Production NC II',
  status: 'submitted',
  completeness: 70,
  missingRequirements: 'Missing PSA',
  ...over,
});

const rows = [
  row({ referenceNo: 'A', status: 'confirmed', scholarId: 'MIF-2026-0001', completeness: 100, fullName: 'Ana Reyes' }),
  row({ referenceNo: 'B', status: 'verified', fullName: 'Ben Cruz' }),
  row({ referenceNo: 'C', status: 'confirmed', scholarId: 'BST-2026-0001', courseName: 'Shielded Metal Arc Welding NC II', fullName: 'Carl Diaz' }),
  row({ referenceNo: 'D', status: 'returned', courseName: 'Shielded Metal Arc Welding NC II', fullName: 'Dina Lim' }),
];

describe('report filters', () => {
  it('treats only confirmed enrollments as scholars', () => {
    expect(isScholarStatus('confirmed')).toBe(true);
    for (const s of ['submitted', 'verified', 'returned', 'draft', 'archived']) expect(isScholarStatus(s)).toBe(false);
  });

  it('lists who is a scholar and who is not', () => {
    expect(filterReportRows(rows, { scholar: 'scholars', course: '' }).map((r) => r.referenceNo)).toEqual(['A', 'C']);
    expect(filterReportRows(rows, { scholar: 'not_scholars', course: '' }).map((r) => r.referenceNo)).toEqual(['B', 'D']);
    expect(filterReportRows(rows, { scholar: 'all', course: '' })).toHaveLength(4);
  });

  it('narrows by course and combines with the scholar filter', () => {
    const welding = 'Shielded Metal Arc Welding NC II';
    expect(filterReportRows(rows, { scholar: 'all', course: welding }).map((r) => r.referenceNo)).toEqual(['C', 'D']);
    expect(filterReportRows(rows, { scholar: 'scholars', course: welding }).map((r) => r.referenceNo)).toEqual(['C']);
  });

  it('offers each course once, sorted', () => {
    expect(uniqueCourses(rows)).toEqual(['Organic Agriculture Production NC II', 'Shielded Metal Arc Welding NC II']);
  });

  it('describes the filters for the printed header', () => {
    expect(describeFilters({ scholar: 'scholars', course: 'Welding', institution: 'MIF' })).toBe(
      'Enrolled trainees only (confirmed) · Course: Welding · Campus: MIF',
    );
    expect(describeFilters({ scholar: 'all', course: '', institution: 'ALL' })).toContain('All authorized campuses');
  });
});

describe('printable report', () => {
  const metadata: ReportMetadata = {
    reportTitle: 'Scholars of Batch 1',
    institutionLabel: 'Mamburao Integrated Farm',
    generatedBy: 'Registrar One',
    isOfflineSnapshot: false,
    lastSyncedAt: null,
  };

  it('lists every record with the title, campus, who prepared it and signature lines', () => {
    const html = buildPrintableReportHtml(rows, metadata, 'All', new Date('2026-12-01T01:00:00Z'));
    expect(html).toContain('Scholars of Batch 1');
    expect(html).toContain('Mamburao Integrated Farm');
    expect(html).toContain('Prepared by Registrar One');
    expect(html).toContain('MIF-2026-0001');
    expect(html).toContain('4 records');
    expect(html).toContain('Noted by');
    expect(html).toContain('A4 landscape');
  });

  it('escapes names so a record cannot inject markup or scripts', () => {
    const evil = row({ fullName: '<script>alert(1)</script>', missingRequirements: '"><img src=x onerror=alert(1)>' });
    const html = buildPrintableReportHtml([evil], metadata, 'All');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;');
    expect(escapeHtml(`a & "b" 'c'`)).toBe('a &amp; &quot;b&quot; &#39;c&#39;');
  });

  it('says clearly when there are no matching records and when data is an offline snapshot', () => {
    const html = buildPrintableReportHtml([], { ...metadata, isOfflineSnapshot: true, lastSyncedAt: '2026-11-30T10:00:00Z' }, 'All');
    expect(html).toContain('No records match these filters.');
    expect(html).toContain('Offline snapshot');
    expect(html).toContain('0 records');
  });
});
