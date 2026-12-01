import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateAccountForm } from '@/features/auth/components/CreateAccountForm';
import { describeSignupResult, friendlySignupError, signupSchema } from '@/features/auth/signupSchema';

const signUp = vi.fn();
const signOut = vi.fn();

vi.mock('@/lib/supabase', () => ({
  getSupabaseClient: () => ({ auth: { signUp, signOut } }),
}));
vi.mock('@/lib/env', () => ({ isSupabaseConfigured: true }));

const good = {
  fullName: 'Juan Dela Cruz',
  email: 'juan@example.com',
  password: 'StrongPass123',
  confirmPassword: 'StrongPass123',
  agree: true,
};

describe('create account rules', () => {
  it('accepts a complete, strong sign-up', () => {
    expect(signupSchema.safeParse(good).success).toBe(true);
  });

  it('rejects weak passwords, mismatches, bad emails and a missing consent', () => {
    expect(signupSchema.safeParse({ ...good, password: 'short1A', confirmPassword: 'short1A' }).success).toBe(false);
    expect(signupSchema.safeParse({ ...good, password: 'alllowercase123', confirmPassword: 'alllowercase123' }).success).toBe(false);
    expect(signupSchema.safeParse({ ...good, confirmPassword: 'Different123456' }).success).toBe(false);
    expect(signupSchema.safeParse({ ...good, email: 'not-an-email' }).success).toBe(false);
    expect(signupSchema.safeParse({ ...good, agree: false }).success).toBe(false);
    expect(signupSchema.safeParse({ ...good, fullName: '12345' }).success).toBe(false);
  });

  it('describes what happened after sign-up', () => {
    expect(describeSignupResult({ hasSession: false, identityCount: 1 })).toBe('verify_email');
    expect(describeSignupResult({ hasSession: true, identityCount: 1 })).toBe('ready_to_sign_in');
    expect(describeSignupResult({ hasSession: false, identityCount: 0 })).toBe('already_registered');
  });

  it('turns technical errors into plain English', () => {
    expect(friendlySignupError('User already registered')).toMatch(/already has an account/);
    expect(friendlySignupError('email rate limit exceeded')).toMatch(/Too many attempts/);
    expect(friendlySignupError('Failed to fetch')).toMatch(/No internet/);
    expect(friendlySignupError('something strange')).toMatch(/could not create.*something strange/i);
    expect(friendlySignupError('Error sending confirmation email')).toMatch(/SMTP/);
    expect(friendlySignupError('Database error saving new user')).toMatch(/administrator/);
  });
});

describe('Create account form', () => {
  beforeEach(() => {
    signUp.mockReset();
    signOut.mockReset();
  });

  async function fill(user: ReturnType<typeof userEvent.setup>) {
    await user.type(screen.getByLabelText(/Full name/i), good.fullName);
    await user.type(screen.getByLabelText(/Email address/i), good.email);
    await user.type(screen.getByLabelText(/^Password$/i), good.password);
    await user.type(screen.getByLabelText(/Confirm password/i), good.confirmPassword);
    await user.click(screen.getByRole('checkbox'));
  }

  it('sends the verification email and makes the person a scholar-portal sign-up, never a chosen role', async () => {
    signUp.mockResolvedValue({ data: { user: { identities: [{}] }, session: null }, error: null });
    const user = userEvent.setup();
    render(<CreateAccountForm isOnline onBack={vi.fn()} />);
    await fill(user);
    await user.click(screen.getByRole('button', { name: /Create account/i }));

    await waitFor(() => expect(screen.getByTestId('signup-done')).toHaveTextContent(/Check your email/i));
    const args = signUp.mock.calls[0]?.[0] as { email: string; options: { data: Record<string, string> } };
    expect(args.email).toBe('juan@example.com');
    expect(args.options.data).toEqual({ full_name: 'Juan Dela Cruz', signup_source: 'scholar_portal' });
    expect(args.options.data).not.toHaveProperty('role');
  });

  it('says so when the email already has an account', async () => {
    signUp.mockResolvedValue({ data: { user: { identities: [] }, session: null }, error: null });
    const user = userEvent.setup();
    render(<CreateAccountForm isOnline onBack={vi.fn()} />);
    await fill(user);
    await user.click(screen.getByRole('button', { name: /Create account/i }));
    expect(await screen.findByText(/already has an account/i)).toBeInTheDocument();
    expect(screen.queryByTestId('signup-done')).not.toBeInTheDocument();
  });

  it('does not allow creating an account while offline', () => {
    render(<CreateAccountForm isOnline={false} onBack={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Create account/i })).toBeDisabled();
  });

  it('shows validation messages instead of calling the server for a weak password', async () => {
    const user = userEvent.setup();
    render(<CreateAccountForm isOnline onBack={vi.fn()} />);
    await user.type(screen.getByLabelText(/Full name/i), good.fullName);
    await user.type(screen.getByLabelText(/Email address/i), good.email);
    await user.type(screen.getByLabelText(/^Password$/i), 'weak');
    await user.click(screen.getByRole('button', { name: /Create account/i }));
    expect(await screen.findByText('Password must be at least 12 characters.')).toBeInTheDocument();
    expect(signUp).not.toHaveBeenCalled();
  });
});
