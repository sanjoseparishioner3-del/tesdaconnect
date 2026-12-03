import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PortalChooser } from '@/features/auth/components/PortalChooser';
import { readLoginChoice, readPortal, roleMatchesChoice } from '@/features/auth/loginPortal';
import { groupTraineesByBatch, schoolYearsOf, type BatchTraineeRow } from '@/features/records/traineesByBatch';
import { ROLE_LABELS } from '@/types/auth';

vi.mock('@/lib/env', () => ({ isSupabaseConfigured: false }));
vi.mock('@/lib/supabase', () => ({ getSupabaseClient: () => null }));

describe('sign in: institution first, then role', () => {
  it('reads the chosen institution and role from the address', () => {
    expect(readLoginChoice(new URLSearchParams('campus=mif&role=registrar'))).toEqual({ campus: 'MIF', role: 'registrar' });
    expect(readLoginChoice(new URLSearchParams('campus=MIF&role=hacker'))).toEqual({ campus: 'MIF', role: null });
    expect(readPortal(new URLSearchParams('campus=MIF&role=trainee'))).toBe('scholar');
    expect(readPortal(new URLSearchParams('campus=MIF&role=focal_person'))).toBe('staff');
  });

  it('checks the real role against the chosen one', () => {
    expect(roleMatchesChoice('scholar', 'trainee')).toBe(true);
    expect(roleMatchesChoice('applicant', 'trainee')).toBe(true);
    expect(roleMatchesChoice('registrar', 'trainee')).toBe(false);
    expect(roleMatchesChoice('registrar', 'registrar')).toBe(true);
  });

  it('shows the institutions first and the six roles after one is picked', async () => {
    const onPickCampus = vi.fn();
    const onPickRole = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(<PortalChooser campus={null} onPickCampus={onPickCampus} onPickRole={onPickRole} />);
    expect(screen.getByText('Mamburao Integrated Farm')).toBeInTheDocument();
    expect(screen.getByText('Balli School of Technology')).toBeInTheDocument();
    await user.click(screen.getByText('Mamburao Integrated Farm'));
    expect(onPickCampus).toHaveBeenCalledWith('MIF');

    rerender(<PortalChooser campus="MIF" onPickCampus={onPickCampus} onPickRole={onPickRole} />);
    for (const label of ['Trainee', 'Trainer', 'Focal Person', 'Registrar', 'Institutional Administrator', 'System Administrator']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    await user.click(screen.getByText('Trainee'));
    expect(onPickRole).toHaveBeenCalledWith('trainee');
  });

  it('calls scholars Trainees', () => {
    expect(ROLE_LABELS.scholar).toBe('Trainee');
    expect(ROLE_LABELS.applicant).toBe('Trainee Applicant');
  });
});

describe('trainees by school year and batch', () => {
  const row = (id: string, batch: { code: string; name: string; school_year: string | null; batch_number: number | null; capacity: number } | null): BatchTraineeRow => ({
    id,
    learner_name: `Trainee ${id}`,
    scholar_id: `MIF-2026-${id}`,
    reference_no: `TC-${id}`,
    training_batch_id: batch ? batch.code : null,
    courses: { name: 'Organic Agriculture Production NC II' },
    training_batches: batch,
  });
  const b1 = { code: 'OAP-NCII-2026-B1', name: 'Batch 1', school_year: '2026', batch_number: 1, capacity: 25 };
  const b2 = { code: 'OAP-NCII-2026-B2', name: 'Batch 2', school_year: '2026', batch_number: 2, capacity: 25 };
  const old = { code: 'OAP-NCII-2023-B1', name: 'Batch 1', school_year: '2023', batch_number: 1, capacity: 25 };
  const rows = [row('3', b2), row('1', b1), row('2', b1), row('9', old), row('7', null)];

  it('lists the school years, newest first', () => {
    expect(schoolYearsOf(rows)).toEqual(['2026', '2023', 'none']);
  });

  it('shows only the chosen year, grouped Batch 1, Batch 2 in order', () => {
    const groups = groupTraineesByBatch(rows, '2026');
    expect(groups.map((g) => g.label)).toEqual(['Batch 1', 'Batch 2']);
    expect(groups[0]?.trainees.map((t) => t.id)).toEqual(['1', '2']);
    expect(groups[0]?.capacity).toBe(25);
    expect(groupTraineesByBatch(rows, '2023').map((g) => g.code)).toEqual(['OAP-NCII-2023-B1']);
  });
});
