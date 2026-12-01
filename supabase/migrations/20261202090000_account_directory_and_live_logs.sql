-- Account directory (a live copy of the Supabase Auth users) and live activity logs.
--
-- Why: the administrator must see EVERY account that exists in Supabase, including people who created an
-- account but have not opened the verification email yet (they have no profile until they do).
-- public.account_directory mirrors auth.users and is published to Realtime, so the Users page updates
-- the moment someone registers, verifies their email, or signs in.
-- Only the System Administrator can read it. A failure in these triggers never blocks sign-up or sign-in.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS public.account_directory (
  user_id uuid PRIMARY KEY,
  email text NOT NULL,
  full_name text,
  source text NOT NULL DEFAULT 'admin',
  created_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  last_sign_in_at timestamptz
);

ALTER TABLE public.account_directory ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "System administrators read the account directory" ON public.account_directory;
CREATE POLICY "System administrators read the account directory"
  ON public.account_directory FOR SELECT
  TO authenticated
  USING (public.is_system_admin());

-- Nobody writes to it from the app; only the triggers below do.
REVOKE INSERT, UPDATE, DELETE ON public.account_directory FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.sync_account_directory()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_source text;
  v_name text;
BEGIN
  BEGIN
    IF TG_OP = 'DELETE' THEN
      DELETE FROM public.account_directory WHERE user_id = OLD.id;
      RETURN OLD;
    END IF;

    v_source := CASE WHEN COALESCE(NEW.raw_user_meta_data->>'signup_source', '') = 'scholar_portal' THEN 'scholar_portal' ELSE 'admin' END;
    v_name := NULLIF(btrim(COALESCE(NEW.raw_user_meta_data->>'full_name', '')), '');

    INSERT INTO public.account_directory (user_id, email, full_name, source, created_at, verified_at, last_sign_in_at)
    VALUES (NEW.id, lower(COALESCE(NEW.email, '')), v_name, v_source, COALESCE(NEW.created_at, now()), NEW.email_confirmed_at, NEW.last_sign_in_at)
    ON CONFLICT (user_id) DO UPDATE
      SET email = EXCLUDED.email,
          full_name = COALESCE(EXCLUDED.full_name, public.account_directory.full_name),
          verified_at = EXCLUDED.verified_at,
          last_sign_in_at = EXCLUDED.last_sign_in_at;

    IF TG_OP = 'INSERT' THEN
      INSERT INTO public.security_audit_logs (actor_user_id, event, description, metadata)
      VALUES (NULL, 'account.created',
        format('New account created: %s (%s)', lower(COALESCE(NEW.email, '')), CASE WHEN v_source = 'scholar_portal' THEN 'self sign-up' ELSE 'created by an administrator' END),
        jsonb_build_object('user_id', NEW.id, 'source', v_source));
    ELSIF TG_OP = 'UPDATE' AND OLD.email_confirmed_at IS NULL AND NEW.email_confirmed_at IS NOT NULL THEN
      INSERT INTO public.security_audit_logs (actor_user_id, event, description, metadata)
      VALUES (NULL, 'account.email_verified',
        format('Email verified: %s', lower(COALESCE(NEW.email, ''))),
        jsonb_build_object('user_id', NEW.id));
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'account directory sync skipped: %', SQLERRM;
  END;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_account_directory() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_account_directory_insert ON auth.users;
CREATE TRIGGER trg_account_directory_insert
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.sync_account_directory();

DROP TRIGGER IF EXISTS trg_account_directory_update ON auth.users;
CREATE TRIGGER trg_account_directory_update
  AFTER UPDATE OF email, email_confirmed_at, last_sign_in_at, raw_user_meta_data ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.sync_account_directory();

DROP TRIGGER IF EXISTS trg_account_directory_delete ON auth.users;
CREATE TRIGGER trg_account_directory_delete
  AFTER DELETE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.sync_account_directory();

-- Copy the accounts that already exist.
INSERT INTO public.account_directory (user_id, email, full_name, source, created_at, verified_at, last_sign_in_at)
SELECT u.id,
       lower(COALESCE(u.email, '')),
       NULLIF(btrim(COALESCE(u.raw_user_meta_data->>'full_name', '')), ''),
       CASE WHEN COALESCE(u.raw_user_meta_data->>'signup_source', '') = 'scholar_portal' THEN 'scholar_portal' ELSE 'admin' END,
       COALESCE(u.created_at, now()),
       u.email_confirmed_at,
       u.last_sign_in_at
FROM auth.users u
ON CONFLICT (user_id) DO NOTHING;

-- Live updates: accounts, profiles and the activity log.
DO $$
DECLARE
  t text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH t IN ARRAY ARRAY['account_directory', 'profiles', 'security_audit_logs'] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
      ) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
      END IF;
    END LOOP;
  END IF;
END $$;
