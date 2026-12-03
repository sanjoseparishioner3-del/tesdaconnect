import React from 'react';
import { zodResolver } from '@hookform/resolvers/zod';
import { ArrowLeft, Loader2, MailCheck, UserPlus } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AuthStatusMessage } from '@/features/auth/components/AuthStatusMessage';
import { PasswordInput } from '@/features/auth/components/PasswordInput';
import { describeSignupResult, friendlySignupError, signupSchema, type SignupOutcome, type SignupValues } from '@/features/auth/signupSchema';
import { isSupabaseConfigured } from '@/lib/env';
import { getSupabaseClient } from '@/lib/supabase';

/**
 * Create account for scholars and students. The email must be verified before the account can be used,
 * so only real, working email addresses end up with an account.
 */
export function CreateAccountForm({ isOnline, onBack, campusCode = null }: { isOnline: boolean; onBack: () => void; campusCode?: string | null }) {
  const [error, setError] = React.useState<string | null>(null);
  const [outcome, setOutcome] = React.useState<{ kind: SignupOutcome; email: string } | null>(null);

  const form = useForm<SignupValues>({
    resolver: zodResolver(signupSchema),
    defaultValues: { fullName: '', email: '', password: '', confirmPassword: '', agree: false },
  });
  const errors = form.formState.errors;

  async function onSubmit(values: SignupValues) {
    setError(null);
    const client = getSupabaseClient();
    if (!isSupabaseConfigured || !client) {
      setError('Creating an account is not available right now.');
      return;
    }
    if (!isOnline) {
      setError('You are offline. Connect to the internet to create your account.');
      return;
    }
    const result = await client.auth.signUp({
      email: values.email,
      password: values.password,
      options: {
        data: {
          full_name: values.fullName.trim(),
          signup_source: 'scholar_portal',
          ...(campusCode ? { institution_code: campusCode } : {}),
        },
        emailRedirectTo: `${window.location.origin}/login`,
      },
    });
    if (result.error) {
      setError(friendlySignupError(result.error.message));
      return;
    }
    const kind = describeSignupResult({
      hasSession: Boolean(result.data.session),
      identityCount: result.data.user?.identities ? result.data.user.identities.length : null,
    });
    if (kind === 'already_registered') {
      setError('This email already has an account. Sign in instead, or use Forgot Password.');
      return;
    }
    if (result.data.session) {
      // The person signs in themselves from the sign-in screen.
      await client.auth.signOut();
    }
    setOutcome({ kind, email: values.email });
  }

  if (outcome) {
    return (
      <div className="space-y-4" data-testid="signup-done">
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 p-5 text-center">
          <MailCheck className="h-8 w-8 text-emerald-700" aria-hidden="true" />
          {outcome.kind === 'verify_email' ? (
            <>
              <p className="text-sm font-bold text-emerald-950">Check your email</p>
              <p className="text-xs leading-relaxed text-emerald-900">
                We sent a verification link to <strong>{outcome.email}</strong>. Open the email and tap the link. After that, sign in with your email and password.
                If you do not see it, check your Spam folder.
              </p>
            </>
          ) : (
            <>
              <p className="text-sm font-bold text-emerald-950">Account created</p>
              <p className="text-xs leading-relaxed text-emerald-900">You can now sign in with {outcome.email}.</p>
            </>
          )}
        </div>
        <Button type="button" className="h-11 w-full rounded-xl" onClick={onBack}>
          Go to Sign In
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-3.5" noValidate>
      {error && <AuthStatusMessage variant="error" message={error} />}

      <div className="space-y-1.5">
        <Label htmlFor="signup-name" className="text-xs font-semibold text-[#0F172A]">
          Full name
        </Label>
        <Input id="signup-name" autoComplete="name" className="h-11 rounded-xl" {...form.register('fullName')} />
        {errors.fullName && <p className="text-xs text-red-700">{errors.fullName.message}</p>}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="signup-email" className="text-xs font-semibold text-[#0F172A]">
          Email address
        </Label>
        <Input id="signup-email" type="email" autoComplete="email" inputMode="email" className="h-11 rounded-xl" {...form.register('email')} />
        <p className="text-[11px] text-slate-500">Use a real email you can open. We will send a verification link to it.</p>
        {errors.email && <p className="text-xs text-red-700">{errors.email.message}</p>}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="signup-password" className="text-xs font-semibold text-[#0F172A]">
          Password
        </Label>
        <PasswordInput id="signup-password" autoComplete="new-password" {...form.register('password')} />
        <p className="text-[11px] text-slate-500">At least 12 characters, with upper and lower case letters and a number.</p>
        {errors.password && <p className="text-xs text-red-700">{errors.password.message}</p>}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="signup-confirm" className="text-xs font-semibold text-[#0F172A]">
          Confirm password
        </Label>
        <PasswordInput id="signup-confirm" autoComplete="new-password" {...form.register('confirmPassword')} />
        {errors.confirmPassword && <p className="text-xs text-red-700">{errors.confirmPassword.message}</p>}
      </div>

      <div className="space-y-1">
        <label className="flex items-start gap-2 text-xs leading-relaxed text-slate-700">
          <input type="checkbox" className="mt-0.5 h-4 w-4 rounded border-slate-300" {...form.register('agree')} />
          <span>I agree that my details will be used for my TESDA training registration, as stated in the Data Privacy Act (RA 10173).</span>
        </label>
        {errors.agree && <p className="text-xs text-red-700">{errors.agree.message}</p>}
      </div>

      <Button
        type="submit"
        disabled={form.formState.isSubmitting || !isOnline}
        className="h-11 w-full rounded-xl bg-[#047857] text-sm font-semibold text-white hover:bg-[#065f46]"
      >
        {form.formState.isSubmitting ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Creating account...
          </>
        ) : (
          <>
            <UserPlus className="h-4 w-4" aria-hidden="true" /> Create account
          </>
        )}
      </Button>

      <button type="button" onClick={onBack} className="mx-auto flex items-center gap-1.5 text-xs font-semibold text-[#047857] hover:underline">
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> I already have an account
      </button>
    </form>
  );
}
