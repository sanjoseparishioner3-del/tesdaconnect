import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { readPortal } from '@/features/auth/loginPortal';
import { UserGuidePage } from '@/features/help/UserGuidePage';
import {
  civilStatusLabel,
  latestBirthdate,
  mis0301Schema,
  sanitizeContactNumber,
  createEmptyMis0301Values,
} from '@/lib/forms/mis0301Schema';
import { FLAT_SIDEBAR_ITEMS, resolveRoleDefaultRoute } from '@/lib/rbac';
import { useAuthStore } from '@/stores/authStore';
import type { AppRole, UserProfile } from '@/types/auth';

function profileFor(role: AppRole): UserProfile {
  return {
    id: `user-${role}`,
    email: `${role}@example.org`,
    fullName: role,
    username: null,
    role,
    accountStatus: 'active',
    forcePasswordChange: false,
    passwordExpiresAt: null,
    passwordExpiryExempt: true,
    lastLoginAt: null,
    institutions: [],
  };
}

function validValues() {
  return {
    ...createEmptyMis0301Values('11111111-1111-1111-1111-111111111111'),
    entry_date: '2026-11-01',
    last_name: 'Dela Cruz',
    first_name: 'Juan',
    address_line: '12 Rizal St',
    barangay: 'Poblacion',
    city_municipality: 'Mamburao',
    province: 'Occidental Mindoro',
    region: 'MIMAROPA',
    contact_number: '09171234567',
    nationality: 'Filipino',
    sex: 'Male' as const,
    civil_status: 'Single',
    employment_status: 'Wage-Employed',
    birthdate: '2000-05-01',
    educational_attainment: 'High School Graduate',
    guardian_name: 'Maria Dela Cruz',
    guardian_address: '12 Rizal St',
    classifications: ['4Ps Beneficiary'],
    course_id: '22222222-2222-2222-2222-222222222222',
    privacy_consent: true,
  };
}

describe('registration form rules from the panel', () => {
  it('does not require a middle name or an extension name', () => {
    const result = mis0301Schema.safeParse({ ...validValues(), middle_name: '', extension_name: '' });
    expect(result.success).toBe(true);
  });

  it('accepts only an 11-digit contact number made of digits', () => {
    expect(mis0301Schema.safeParse({ ...validValues(), contact_number: '09171234567' }).success).toBe(true);
    for (const bad of ['0917123456', '091712345678', '0917-123-4567', '+639171234567', '0917 123 4567', '09171234abc']) {
      expect(mis0301Schema.safeParse({ ...validValues(), contact_number: bad }).success).toBe(false);
    }
  });

  it('removes letters, spaces and symbols while typing and stops at 11 digits', () => {
    expect(sanitizeContactNumber('0917-123 4567#')).toBe('09171234567');
    expect(sanitizeContactNumber('0917123456789')).toBe('09171234567');
    expect(sanitizeContactNumber('abc')).toBe('');
  });

  it('does not accept today or a future birthdate', () => {
    const now = new Date(2026, 10, 25);
    expect(latestBirthdate(now)).toBe('2026-11-24');
    const today = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const todayIso = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    const tomorrowIso = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
    expect(mis0301Schema.safeParse({ ...validValues(), birthdate: todayIso }).success).toBe(false);
    expect(mis0301Schema.safeParse({ ...validValues(), birthdate: tomorrowIso }).success).toBe(false);
    expect(mis0301Schema.safeParse({ ...validValues(), birthdate: '1999-12-31' }).success).toBe(true);
  });

  it('labels the widowed option by sex while keeping the official stored value', () => {
    expect(civilStatusLabel('Widow/er', 'Female')).toBe('Widow');
    expect(civilStatusLabel('Widow/er', 'Male')).toBe('Widower');
    expect(civilStatusLabel('Widow/er', undefined)).toBe('Widow/er');
    expect(civilStatusLabel('Single', 'Female')).toBe('Single');
  });
});

describe('navigation rules from the panel', () => {
  it('opens the Dashboard first for every staff role', () => {
    for (const role of ['system_administrator', 'institutional_administrator', 'registrar', 'focal_person', 'trainer'] as const) {
      expect(resolveRoleDefaultRoute(role)).toBe('/dashboard');
    }
  });

  it('calls the menu item Schedules (the word Announcements has its own page) and has an Activity Log', () => {
    const labels = FLAT_SIDEBAR_ITEMS.map((i) => i.label);
    expect(labels).toContain('Schedules');
    expect(labels).toContain('Activity Log');
    expect(labels).not.toContain('Schedules & Announcements');
  });

  it('opens the staff portal only when asked', () => {
    expect(readPortal(new URLSearchParams(''))).toBe('scholar');
    expect(readPortal(new URLSearchParams('portal=staff'))).toBe('staff');
    expect(readPortal(new URLSearchParams('portal=other'))).toBe('scholar');
  });
});

describe('user guide is filtered by role', () => {
  beforeEach(() => {
    useAuthStore.setState({ profile: null });
  });

  it('shows a scholar only the scholar guide', () => {
    useAuthStore.setState({ profile: profileFor('scholar') });
    render(
      <MemoryRouter>
        <UserGuidePage />
      </MemoryRouter>,
    );
    expect(screen.getAllByText('Trainee').length).toBeGreaterThan(0);
    expect(screen.queryByText('Registrar')).not.toBeInTheDocument();
    expect(screen.queryByText('Focal Person')).not.toBeInTheDocument();
    expect(screen.queryByText('System Administrator', { selector: '[class*="text-base"]' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Core End-to-End Workflow/)).not.toBeInTheDocument();
  });

  it('shows a registrar only the registrar guide', () => {
    useAuthStore.setState({ profile: profileFor('registrar') });
    render(
      <MemoryRouter>
        <UserGuidePage />
      </MemoryRouter>,
    );
    expect(screen.getAllByText('Registrar').length).toBeGreaterThan(0);
    expect(screen.queryByText('Focal Person')).not.toBeInTheDocument();
    expect(screen.queryByText('Trainer')).not.toBeInTheDocument();
  });
});
