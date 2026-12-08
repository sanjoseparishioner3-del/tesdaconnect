export type LoginPortal = 'scholar' | 'staff';

export type LoginRoleKey =
  | 'trainee'
  | 'trainer'
  | 'focal_person'
  | 'registrar'
  | 'institutional_administrator'
  | 'system_administrator';

export const LOGIN_ROLES: Array<{ key: LoginRoleKey; label: string; hint: string }> = [
  { key: 'trainee', label: 'Trainee', hint: 'Register, upload documents and follow your training' },
  { key: 'trainer', label: 'Trainer', hint: 'Charts, tasks, scoring and Institutional Assessment' },
  { key: 'registrar', label: 'Registrar', hint: 'Enrollment, batches and trainee records' },
  { key: 'institutional_administrator', label: 'Institutional Administrator', hint: 'Manage your institution' },
  { key: 'system_administrator', label: 'System Administrator', hint: 'All institutions and accounts' },
];

export interface PublicInstitution {
  code: string;
  name: string;
  operating_status: string;
}

/** Shown when the list cannot be loaded (for example offline). */
export const FALLBACK_INSTITUTIONS: PublicInstitution[] = [
  { code: 'MIF', name: 'Mamburao Integrated Farm', operating_status: 'active' },
  { code: 'BST', name: 'Balli School of Technology', operating_status: 'upcoming' },
];

export interface LoginChoice {
  campus: string | null;
  role: LoginRoleKey | null;
}

/** The sign-in page asks for the institution first, then the role, then shows the form. */
export function readLoginChoice(params: URLSearchParams): LoginChoice {
  const campus = (params.get('campus') ?? '').trim().toUpperCase();
  const role = params.get('role');
  const valid = LOGIN_ROLES.some((r) => r.key === role) ? (role as LoginRoleKey) : null;
  return { campus: /^[A-Z0-9]{2,10}$/.test(campus) ? campus : null, role: valid };
}

/** Trainees use the trainee portal (with Create account). Every other role uses the staff portal. */
export function readPortal(params: URLSearchParams): LoginPortal {
  const { role } = readLoginChoice(params);
  if (role) return role === 'trainee' ? 'scholar' : 'staff';
  return params.get('portal') === 'staff' ? 'staff' : 'scholar';
}

export function roleLabel(key: LoginRoleKey | null): string {
  return LOGIN_ROLES.find((r) => r.key === key)?.label ?? '';
}

/** True when the account's real role matches the role picked on the sign-in page. */
export function roleMatchesChoice(actualRole: string, choice: LoginRoleKey | null): boolean {
  if (!choice) return true;
  if (choice === 'trainee') return actualRole === 'scholar' || actualRole === 'applicant';
  // Focal Person accounts became Trainers.
  if (choice === 'trainer') return actualRole === 'trainer' || actualRole === 'focal_person';
  return actualRole === choice;
}
