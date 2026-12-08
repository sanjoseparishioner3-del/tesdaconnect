import type { AppRole } from '@/types/auth';

export type SelectableTargetGroup = 'scholars' | 'registrar' | 'focal_person' | 'trainer';
export type AnnouncementType = 'general' | 'schedule' | 'deadline';

export interface TargetGroupOption {
  id: SelectableTargetGroup;
  label: string;
}

export interface AnnouncementTypeTheme {
  type: AnnouncementType;
  label: string;
  cardClass: string;
  badgeClass: string;
  chipClass: string;
  calendarColor: string;
}

const ANNOUNCEMENT_THEMES: Record<AnnouncementType, AnnouncementTypeTheme> = {
  general: {
    type: 'general',
    label: 'General Bulletin',
    cardClass: 'border-emerald-200 bg-emerald-50/50',
    badgeClass: 'border-emerald-300 bg-emerald-100 text-emerald-900',
    chipClass: 'bg-emerald-50 text-emerald-800',
    calendarColor: '#059669',
  },
  schedule: {
    type: 'schedule',
    label: 'Scheduled Session / Event',
    cardClass: 'border-blue-200 bg-blue-50/50',
    badgeClass: 'border-blue-300 bg-blue-100 text-blue-900',
    chipClass: 'bg-blue-50 text-blue-800',
    calendarColor: '#2563eb',
  },
  deadline: {
    type: 'deadline',
    label: 'Requirement / Filing Deadline',
    cardClass: 'border-orange-200 bg-orange-50/60',
    badgeClass: 'border-orange-300 bg-orange-100 text-orange-900',
    chipClass: 'bg-orange-50 text-orange-800',
    calendarColor: '#ea580c',
  },
};

export function getAnnouncementTypeTheme(type?: string | null): AnnouncementTypeTheme {
  if (type === 'schedule' || type === 'deadline' || type === 'general') {
    return ANNOUNCEMENT_THEMES[type];
  }
  return ANNOUNCEMENT_THEMES.general;
}

export function getAllowedAnnouncementTargetsForRole(role?: AppRole | null): TargetGroupOption[] {
  if (role === 'system_administrator' || role === 'institutional_administrator') {
    return [
      { id: 'scholars', label: 'Trainees' },
      { id: 'registrar', label: 'Registrar' },
      { id: 'trainer', label: 'Trainer' },
    ];
  }
  if (role === 'registrar') {
    return [
      { id: 'trainer', label: 'Trainer' },
      { id: 'scholars', label: 'Trainees' },
    ];
  }
  return [];
}

export function canRolePublishAnnouncements(role?: AppRole | null): boolean {
  return (
    role === 'system_administrator' ||
    role === 'institutional_administrator' ||
    role === 'registrar'
  );
}

export function targetRolesToSelectableGroups(targetRoles?: string[] | null): SelectableTargetGroup[] {
  if (!Array.isArray(targetRoles)) return [];
  const groups: SelectableTargetGroup[] = [];
  if (targetRoles.includes('scholar') || targetRoles.includes('applicant')) groups.push('scholars');
  if (targetRoles.includes('registrar')) groups.push('registrar');
  if (targetRoles.includes('focal_person')) groups.push('focal_person');
  if (targetRoles.includes('trainer')) groups.push('trainer');
  return groups;
}

export function isUserAllowedToViewAnnouncement(params: {
  role?: AppRole | null;
  userId?: string | null;
  authorUserId?: string | null;
  targetRoles?: string[] | null;
}): boolean {
  const { role, userId, authorUserId, targetRoles } = params;
  if (!role) return false;
  if (role === 'system_administrator' || role === 'institutional_administrator') return true;
  if (userId && authorUserId && userId === authorUserId) return true;
  if (!Array.isArray(targetRoles) || targetRoles.length === 0) return false;
  if (role === 'scholar' || role === 'applicant') {
    return targetRoles.includes('scholar') || targetRoles.includes('applicant');
  }
  return targetRoles.includes(role);
}

export function expandAndSanitizeTargetRoles(
  authorRole: AppRole | null | undefined,
  selectedGroups: SelectableTargetGroup[],
): { targetRoles: string[]; legacyAudience: 'all' | 'scholar' | 'focal_person' | 'staff' } {
  const allowedIds = new Set(getAllowedAnnouncementTargetsForRole(authorRole).map((o) => o.id));
  const cleanGroups = selectedGroups.filter((g) => allowedIds.has(g));
  const targetSet = new Set<string>();

  for (const g of cleanGroups) {
    if (g === 'scholars') {
      targetSet.add('scholar');
      targetSet.add('applicant');
    } else if (g === 'registrar') {
      targetSet.add('registrar');
    } else if (g === 'focal_person') {
      targetSet.add('focal_person');
    } else if (g === 'trainer') {
      // Focal Person was merged into Trainer; reach any account not yet moved over too.
      targetSet.add('trainer');
      targetSet.add('focal_person');
    }
  }

  const targetRoles = Array.from(targetSet);

  let legacyAudience: 'all' | 'scholar' | 'focal_person' | 'staff' = 'scholar';
  const hasScholars = cleanGroups.includes('scholars');
  const hasStaff =
    cleanGroups.includes('registrar') ||
    cleanGroups.includes('focal_person') ||
    cleanGroups.includes('trainer');

  if (hasScholars && hasStaff) {
    legacyAudience = 'all';
  } else if (cleanGroups.includes('registrar') || cleanGroups.includes('trainer')) {
    legacyAudience = 'staff';
  } else if (cleanGroups.includes('focal_person')) {
    legacyAudience = 'focal_person';
  }

  return { targetRoles, legacyAudience };
}

export function formatTargetRolesSummary(targetRoles?: string[] | null, fallbackAudience?: string): string {
  if (!Array.isArray(targetRoles) || targetRoles.length === 0) {
    return fallbackAudience ?? 'all';
  }
  const labels: string[] = [];
  if (targetRoles.includes('scholar') || targetRoles.includes('applicant')) labels.push('Trainees');
  if (targetRoles.includes('registrar')) labels.push('Registrar');
  if (targetRoles.includes('focal_person') && !targetRoles.includes('trainer')) labels.push('Trainer');
  if (targetRoles.includes('trainer')) labels.push('Trainer');
  return labels.length > 0 ? labels.join(' · ') : fallbackAudience ?? 'all';
}
