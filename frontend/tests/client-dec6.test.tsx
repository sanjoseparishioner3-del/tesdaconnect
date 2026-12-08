import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoursesAndMaterialsPage } from '@/features/courses/CoursesAndMaterialsPage';
import { RegistrationIntakeWorkspace } from '@/features/intake/RegistrationIntakeWorkspace';
import { filterBatchGroups, groupTraineesByBatch, type BatchTraineeRow } from '@/features/records/traineesByBatch';
import { TrainingSchedulesPage } from '@/features/schedules/TrainingSchedulesPage';
import {
  expandAndSanitizeTargetRoles,
  getAllowedAnnouncementTargetsForRole,
  getAnnouncementTypeTheme,
  isUserAllowedToViewAnnouncement,
} from '@/lib/announcements/audienceRules';
import { createEmptyMis0301Values, mis0301Schema } from '@/lib/forms/mis0301Schema';
import { useAuthStore } from '@/stores/authStore';
import { useConnectivityStore } from '@/stores/connectivityStore';

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/lib/env', () => ({
  env: {
    VITE_APP_NAME: 'TCTESDAConnect',
    VITE_SUPABASE_URL: '',
    VITE_SUPABASE_ANON_KEY: '',
    VITE_SENTRY_DSN: '',
    VITE_SENTRY_ENVIRONMENT: 'test',
    VITE_OFFLINE_MAX_TTL_HOURS: 12,
  },
  isSupabaseConfigured: false,
}));

vi.mock('@/lib/supabase', () => ({
  getSupabaseClient: () => null,
}));

function renderIntake() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <RegistrationIntakeWorkspace embedded />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Client changes (Dec 6)', () => {
  beforeEach(() => {
    useAuthStore.getState().clearAuth();
    useConnectivityStore.getState().setOnline(true);
    useAuthStore.getState().setProfile({
      id: 'scholar-1',
      email: 'scholar1@bst.tesda.ph',
      fullName: 'Juan Dela Cruz',
      username: 'scholar1',
      role: 'scholar',
      accountStatus: 'active',
      forcePasswordChange: false,
      passwordExpiresAt: null,
      passwordExpiryExempt: true,
      lastLoginAt: null,
      institutions: [{ institutionId: 'bst-1', code: 'BST', name: 'Balli School of Technology', isPrimary: true }],
    });
  });

  it('requires Last Name and allows a single dot (.) when a trainee has no last name', () => {
    const validWithDot = mis0301Schema.safeParse({
      ...createEmptyMis0301Values('bst-1'),
      last_name: '.',
      first_name: 'Maria',
      address_line: '123 Rizal St.',
      barangay: 'Poblacion',
      city_municipality: 'San Jose',
      province: 'Occidental Mindoro',
      region: 'IV-B',
      contact_number: '09171234567',
      nationality: 'Filipino',
      sex: 'Female',
      civil_status: 'Single',
      employment_status: 'Unemployed',
      birthdate: '2002-05-10',
      educational_attainment: 'Senior High (K-12)',
      guardian_name: 'Pedro Santos',
      guardian_address: '123 Rizal St.',
      classifications: ['Student'],
      institution_id: 'bst-1',
      course_id: 'course-1',
      privacy_consent: true,
    });
    expect(validWithDot.success).toBe(true);

    const emptyLastName = mis0301Schema.safeParse({
      ...createEmptyMis0301Values('bst-1'),
      last_name: '   ',
      first_name: 'Maria',
    });
    expect(emptyLastName.success).toBe(false);
  });

  it('shows Submit button on step 3 (Course section) and shows the Last Name dot hint', async () => {
    const user = userEvent.setup();
    renderIntake();

    expect(screen.getByText(/If you have no last name, type a dot \(\.\)\./i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save Draft/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Submit Registration/i })).not.toBeInTheDocument();

    // Jump to step 3 (4. Course & Privacy Consent)
    await user.click(screen.getByRole('button', { name: /4\. Course/i }));
    expect(screen.getByRole('button', { name: /Save Draft/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Submit Registration/i })).toBeInTheDocument();
  });

  it('includes Trainer in Announcement target roles, enforces strict visibility, and maps type colors', () => {
    expect(getAllowedAnnouncementTargetsForRole('institutional_administrator').map((t) => t.id)).toContain('trainer');
    expect(getAllowedAnnouncementTargetsForRole('registrar').map((t) => t.id)).toContain('trainer');

    const trainerTargeted = expandAndSanitizeTargetRoles('registrar', ['trainer']);
    expect(trainerTargeted.targetRoles).toEqual(['trainer', 'focal_person']);

    expect(isUserAllowedToViewAnnouncement({ role: 'trainer', targetRoles: ['trainer'] })).toBe(true);
    expect(isUserAllowedToViewAnnouncement({ role: 'trainer', targetRoles: ['scholar', 'applicant'] })).toBe(false);
    expect(isUserAllowedToViewAnnouncement({ role: 'focal_person', targetRoles: ['trainer'] })).toBe(false);
    expect(isUserAllowedToViewAnnouncement({ role: 'registrar', userId: 'reg-1', authorUserId: 'reg-2', targetRoles: ['scholar'] })).toBe(false);
    expect(isUserAllowedToViewAnnouncement({ role: 'registrar', userId: 'reg-1', authorUserId: 'reg-1', targetRoles: ['scholar'] })).toBe(true);

    expect(getAnnouncementTypeTheme('general').badgeClass).toContain('emerald');
    expect(getAnnouncementTypeTheme('schedule').badgeClass).toContain('blue');
    expect(getAnnouncementTypeTheme('deadline').badgeClass).toContain('orange');
  });

  it('filters grouped trainees by batch key as well as school year', () => {
    const row = (id: string, batchCode: string, batchNumber: number): BatchTraineeRow => ({
      id,
      learner_name: `Trainee ${id}`,
      scholar_id: `BST-2026-${id}`,
      reference_no: `TC-${id}`,
      training_batch_id: batchCode,
      courses: { name: 'Shielded Metal Arc Wielding NC II' },
      training_batches: { code: batchCode, name: `Batch ${batchNumber}`, school_year: '2026', batch_number: batchNumber, capacity: 25 },
    });

    const groups = groupTraineesByBatch(
      [row('1', 'SMAW-2026-B1', 1), row('2', 'SMAW-2026-B2', 2)],
      '2026',
    );
    expect(filterBatchGroups(groups, 'all')).toHaveLength(2);
    const onlyB2 = filterBatchGroups(groups, 'SMAW-2026-B2');
    expect(onlyB2).toHaveLength(1);
    expect(onlyB2[0]?.trainees.map((t) => t.id)).toEqual(['2']);
  });

  it('scopes TrainingSchedulesPage institution compliance badge to own campus for Institutional Admin and allows adding schedules', async () => {
    const user = userEvent.setup();
    useAuthStore.getState().setProfile({
      id: 'inst-admin-bst',
      email: 'instadmin@bst.tesda.ph',
      fullName: 'Elena Reyes',
      username: 'instadmin_bst',
      role: 'institutional_administrator',
      accountStatus: 'active',
      forcePasswordChange: false,
      passwordExpiresAt: null,
      passwordExpiryExempt: true,
      lastLoginAt: null,
      institutions: [{ institutionId: 'bst-1', code: 'BST', name: 'Balli School of Technology', isPrimary: true }],
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <TrainingSchedulesPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole('button', { name: /Duration Compliance/i }));
    expect(screen.getByText(/BST Only/i)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Filter institution/i })).not.toBeInTheDocument();
  });

  it('locks Register Course Qualification institution to own campus for Institutional Admin on CoursesAndMaterialsPage', () => {
    useAuthStore.getState().setProfile({
      id: 'inst-admin-bst',
      email: 'instadmin@bst.tesda.ph',
      fullName: 'Elena Reyes',
      username: 'instadmin_bst',
      role: 'institutional_administrator',
      accountStatus: 'active',
      forcePasswordChange: false,
      passwordExpiresAt: null,
      passwordExpiryExempt: true,
      lastLoginAt: null,
      institutions: [{ institutionId: 'bst-1', code: 'BST', name: 'Balli School of Technology', isPrimary: true }],
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <CoursesAndMaterialsPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText(/courses & learning materials/i)).toBeInTheDocument();
    expect(screen.queryByText(/Mamburao Integrated Farm/i)).not.toBeInTheDocument();
  });
});
