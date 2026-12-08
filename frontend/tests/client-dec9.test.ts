import { describe, expect, it } from 'vitest';
import { LOGIN_ROLES, roleMatchesChoice } from '@/features/auth/loginPortal';
import { getAllowedAnnouncementTargetsForRole } from '@/lib/announcements/audienceRules';
import { loadPhotoBytes } from '@/lib/forms/generateDigitalIdPdf';
import { ASSIGNABLE_ROLES, ROLE_LABELS } from '@/types/auth';

describe('Focal Person merged into Trainer', () => {
  it('offers only five roles to sign in with', () => {
    expect(LOGIN_ROLES.map((r) => r.key)).toEqual(['trainee', 'trainer', 'registrar', 'institutional_administrator', 'system_administrator']);
  });

  it('never offers Focal Person when giving a role, and shows old ones as Trainer', () => {
    expect(ASSIGNABLE_ROLES).not.toContain('focal_person');
    expect(ROLE_LABELS.focal_person).toBe('Trainer');
  });

  it('does not list Focal Person as an announcement recipient', () => {
    expect(getAllowedAnnouncementTargetsForRole('institutional_administrator').map((t) => t.id)).toEqual(['scholars', 'registrar', 'trainer']);
  });
});

describe('each role signs in only through its own form', () => {
  it('refuses a trainee on the registrar form and a registrar on the trainer form', () => {
    expect(roleMatchesChoice('scholar', 'registrar')).toBe(false);
    expect(roleMatchesChoice('registrar', 'trainer')).toBe(false);
    expect(roleMatchesChoice('system_administrator', 'trainee')).toBe(false);
  });

  it('accepts the matching role, and old Focal Person accounts on the Trainer form', () => {
    expect(roleMatchesChoice('scholar', 'trainee')).toBe(true);
    expect(roleMatchesChoice('trainer', 'trainer')).toBe(true);
    expect(roleMatchesChoice('focal_person', 'trainer')).toBe(true);
  });
});

describe('Digital ID picture', () => {
  it('reads a saved JPEG or PNG picture for the printed ID', async () => {
    const png = await loadPhotoBytes('data:image/png;base64,iVBORw0KGgo=');
    expect(png?.type).toBe('png');
    expect(png?.bytes.length).toBeGreaterThan(0);
    const jpg = await loadPhotoBytes('data:image/jpeg;base64,/9j/4AAQ');
    expect(jpg?.type).toBe('jpg');
  });

  it('ignores missing or unsupported pictures', async () => {
    expect(await loadPhotoBytes(null)).toBeNull();
    expect(await loadPhotoBytes('data:image/gif;base64,R0lGOD')).toBeNull();
  });
});
