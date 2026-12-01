import type { ReportMetadata, TraineeSummaryRow } from '@/lib/reports/exportReports';

export function escapeHtml(value: string | number | null | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A clean one-document layout for printing. Every value is escaped, so records cannot inject markup. */
export function buildPrintableReportHtml(
  rows: TraineeSummaryRow[],
  metadata: ReportMetadata,
  filterSummary: string,
  now: Date = new Date(),
): string {
  const printed = now.toLocaleString('en-PH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Manila' });
  const body = rows
    .map(
      (r, i) => `<tr>
        <td class="n">${i + 1}</td>
        <td>${escapeHtml(r.scholarId ?? r.referenceNo)}</td>
        <td>${escapeHtml(r.fullName)}</td>
        <td>${escapeHtml(r.courseName)}</td>
        <td class="cap">${escapeHtml(r.status)}</td>
        <td class="n">${escapeHtml(r.completeness)}%</td>
        <td>${escapeHtml(r.missingRequirements)}</td>
      </tr>`,
    )
    .join('');

  const offline = metadata.isOfflineSnapshot
    ? `<p class="warn">Offline snapshot: this report shows data saved on this device${
        metadata.lastSyncedAt ? ` (last synced ${escapeHtml(metadata.lastSyncedAt)})` : ''
      }, not the live server.</p>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(metadata.reportTitle)}</title>
<style>
  @page { size: A4 landscape; margin: 14mm; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #0f172a; }
  h1 { font-size: 16px; margin: 0 0 2px; }
  .meta { color: #475569; margin: 0 0 8px; }
  .warn { background: #fef3c7; border: 1px solid #f59e0b; padding: 6px 8px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { border: 1px solid #94a3b8; padding: 4px 6px; text-align: left; vertical-align: top; }
  th { background: #e2e8f0; }
  td.n { text-align: right; white-space: nowrap; }
  td.cap { text-transform: capitalize; }
  tr { page-break-inside: avoid; }
  .sign { display: flex; gap: 48px; margin-top: 36px; }
  .sign div { flex: 1; border-top: 1px solid #0f172a; padding-top: 4px; }
</style>
</head>
<body>
  <h1>${escapeHtml(metadata.reportTitle)}</h1>
  <p class="meta">${escapeHtml(metadata.institutionLabel)} · Prepared by ${escapeHtml(metadata.generatedBy)} · ${escapeHtml(printed)}</p>
  <p class="meta">${escapeHtml(filterSummary)} · ${rows.length} record${rows.length === 1 ? '' : 's'}</p>
  ${offline}
  <table>
    <thead><tr><th>#</th><th>Scholar ID / Reference</th><th>Name</th><th>Course</th><th>Status</th><th>Complete</th><th>Notes</th></tr></thead>
    <tbody>${body || '<tr><td colspan="7">No records match these filters.</td></tr>'}</tbody>
  </table>
  <div class="sign"><div>Prepared by</div><div>Noted by</div></div>
</body>
</html>`;
}

/** Opens the printable report in a new window and starts the print dialog. Returns false if the window was blocked. */
export function printReport(html: string): boolean {
  const win = window.open('', '_blank', 'width=1100,height=800');
  if (!win) return false;
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.focus();
  setTimeout(() => {
    try {
      win.print();
    } catch {
      /* the person can print from the window */
    }
  }, 400);
  return true;
}
