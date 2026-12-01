-- Self sign-up for scholars and students (Create account on the Scholar portal).
--
-- A person who creates an account from the Scholar portal gets an APPLICANT profile, and only AFTER the
-- email address is verified. Until then no profile exists, so the account cannot be used.
-- The role is always 'applicant'. It can never be chosen by the person signing up.
-- Staff accounts are made by the administrator function and are not touched by this trigger.
--
-- IMPORTANT (Supabase Dashboard): Authentication > Sign In / Providers > Email > turn ON "Confirm email".
-- If it is off, every sign-up is treated as verified immediately, so fake emails would work.
-- Safe to run more than once.

CREATE OR REPLACE FUNCTION public.handle_self_signup_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name text;
  v_email text := lower(btrim(COALESCE(NEW.email, '')));
BEGIN
  IF COALESCE(NEW.raw_user_meta_data->>'signup_source', '') <> 'scholar_portal' THEN
    RETURN NEW;
  END IF;
  IF NEW.email_confirmed_at IS NULL OR v_email = '' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = NEW.id) THEN
    RETURN NEW;
  END IF;

  v_name := btrim(regexp_replace(COALESCE(NEW.raw_user_meta_data->>'full_name', ''), '[[:space:]]+', ' ', 'g'));
  IF length(v_name) < 3 THEN
    v_name := split_part(v_email, '@', 1);
  END IF;

  INSERT INTO public.profiles (id, email, full_name, role, account_status)
  VALUES (NEW.id, v_email, left(v_name, 255), 'applicant', 'active')
  ON CONFLICT DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_self_signup_user() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_self_signup_profile_insert ON auth.users;
CREATE TRIGGER trg_self_signup_profile_insert
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_self_signup_user();

DROP TRIGGER IF EXISTS trg_self_signup_profile_confirm ON auth.users;
CREATE TRIGGER trg_self_signup_profile_confirm
  AFTER UPDATE OF email_confirmed_at ON auth.users
  FOR EACH ROW
  WHEN (OLD.email_confirmed_at IS NULL AND NEW.email_confirmed_at IS NOT NULL)
  EXECUTE FUNCTION public.handle_self_signup_user();
