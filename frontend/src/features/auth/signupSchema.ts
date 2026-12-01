import { z } from 'zod';

/** Same strength rule as the password change screen (12+ characters, upper, lower, number). */
export const signupSchema = z
  .object({
    fullName: z
      .string()
      .trim()
      .min(3, 'Enter your full name.')
      .max(120, 'That name is too long.')
      .regex(/^[\p{L}][\p{L}\s.'-]*$/u, 'Use letters only for your name.'),
    email: z.string().trim().toLowerCase().email('Enter a valid email address.'),
    password: z
      .string()
      .min(12, 'Password must be at least 12 characters.')
      .regex(/[A-Z]/, 'Include at least one uppercase letter.')
      .regex(/[a-z]/, 'Include at least one lowercase letter.')
      .regex(/[0-9]/, 'Include at least one number.'),
    confirmPassword: z.string(),
    agree: z.boolean().refine((value) => value, { message: 'Please agree to the data privacy notice to continue.' }),
  })
  .refine((values) => values.password === values.confirmPassword, {
    path: ['confirmPassword'],
    message: 'The two passwords do not match.',
  });

export type SignupValues = z.infer<typeof signupSchema>;

export type SignupOutcome = 'verify_email' | 'ready_to_sign_in' | 'already_registered';

/** Turns the Supabase sign-up result into one clear message for the person. */
export function describeSignupResult(result: {
  hasSession: boolean;
  identityCount: number | null;
}): SignupOutcome {
  if (result.identityCount === 0) return 'already_registered';
  return result.hasSession ? 'ready_to_sign_in' : 'verify_email';
}

export function friendlySignupError(message: string): string {
  const text = message.toLowerCase();
  if (text.includes('already registered') || text.includes('already been registered')) {
    return 'This email already has an account. Sign in instead, or use Forgot Password.';
  }
  if (text.includes('rate limit') || text.includes('too many') || text.includes('security purposes')) {
    return 'Too many attempts. Please wait a few minutes and try again.';
  }
  if (text.includes('password') && (text.includes('weak') || text.includes('short'))) {
    return 'That password is too weak. Use at least 12 characters with upper and lower case letters and a number.';
  }
  if (text.includes('invalid') && text.includes('email')) {
    return 'That email address is not accepted. Use a real email address you can open.';
  }
  if (text.includes('signups not allowed') || text.includes('signup is disabled')) {
    return 'Creating accounts is turned off right now. Please contact the registrar.';
  }
  if (text.includes('failed to fetch') || text.includes('network')) {
    return 'No internet connection. Connect and try again.';
  }
  if (text.includes('sending') && text.includes('email') || text.includes('smtp')) {
    return 'The verification email could not be sent, so the account was not created. The email settings (SMTP) need to be fixed by the administrator.';
  }
  if (text.includes('database error')) {
    return 'The system could not save the new account. Please tell the administrator.';
  }
  // Keep the original message so the administrator can see what went wrong.
  return `We could not create the account. Please try again in a moment. (${message.trim().slice(0, 140)})`;
}
