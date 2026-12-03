-- Client requests (Dec 3): institution boundaries, sign-in by institution, scholarship packages,
-- trainer Institutional Assessment.
-- Run AFTER 20261202130000_admin_archive_delete_accounts.sql. Safe to run more than once.

-- ---------------------------------------------------------------------------
-- 1. Public list of institutions for the sign-in page (before anyone is signed in).
--    Only the code, name and whether it is open are shown. No other data.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_public_institutions()
RETURNS TABLE (code text, name text, operating_status text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT i.code::text, i.name::text, COALESCE(i.operating_status, 'active')::text
  FROM public.institutions i
  WHERE i.is_active = true
  ORDER BY CASE WHEN COALESCE(i.operating_status, 'active') = 'upcoming' THEN 1 ELSE 0 END, i.display_order, i.code;
$$;

REVOKE ALL ON FUNCTION public.get_public_institutions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_institutions() TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. A trainee who signs up belongs to the institution they chose on the sign-in page.
-- ---------------------------------------------------------------------------
ALTER TABLE public.account_directory ADD COLUMN IF NOT EXISTS institution_code text;

CREATE OR REPLACE FUNCTION public.signup_institution_id(p_meta jsonb)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT i.id FROM public.institutions i WHERE upper(i.code) = upper(COALESCE(p_meta->>'institution_code', '')) AND i.is_active LIMIT 1),
    (SELECT i.id FROM public.institutions i WHERE i.is_active AND COALESCE(i.operating_status, 'active') = 'active' ORDER BY i.display_order, i.code LIMIT 1)
  );
$$;

REVOKE ALL ON FUNCTION public.signup_institution_id(jsonb) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.handle_self_signup_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name text;
  v_email text := lower(btrim(COALESCE(NEW.email, '')));
  v_inst uuid;
BEGIN
  IF COALESCE(NEW.raw_user_meta_data->>'signup_source', '') <> 'scholar_portal' THEN
    RETURN NEW;
  END IF;
  IF NEW.email_confirmed_at IS NULL OR v_email = '' THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = NEW.id) THEN
    v_name := btrim(regexp_replace(COALESCE(NEW.raw_user_meta_data->>'full_name', ''), '[[:space:]]+', ' ', 'g'));
    IF length(v_name) < 3 THEN
      v_name := split_part(v_email, '@', 1);
    END IF;
    INSERT INTO public.profiles (id, email, full_name, role, account_status)
    VALUES (NEW.id, v_email, left(v_name, 255), 'applicant', 'active')
    ON CONFLICT DO NOTHING;
  END IF;

  v_inst := public.signup_institution_id(NEW.raw_user_meta_data);
  IF v_inst IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.institution_user WHERE user_id = NEW.id) THEN
    INSERT INTO public.institution_user (institution_id, user_id, is_primary)
    VALUES (v_inst, NEW.id, true)
    ON CONFLICT DO NOTHING;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_account_directory()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_source text;
  v_name text;
  v_campus text;
BEGIN
  BEGIN
    IF TG_OP = 'DELETE' THEN
      DELETE FROM public.account_directory WHERE user_id = OLD.id;
      RETURN OLD;
    END IF;

    v_source := CASE WHEN COALESCE(NEW.raw_user_meta_data->>'signup_source', '') = 'scholar_portal' THEN 'scholar_portal' ELSE 'admin' END;
    v_name := NULLIF(btrim(COALESCE(NEW.raw_user_meta_data->>'full_name', '')), '');
    SELECT i.code INTO v_campus FROM public.institutions i WHERE i.id = public.signup_institution_id(NEW.raw_user_meta_data);

    INSERT INTO public.account_directory (user_id, email, full_name, source, created_at, verified_at, last_sign_in_at, institution_code)
    VALUES (NEW.id, lower(COALESCE(NEW.email, '')), v_name, v_source, COALESCE(NEW.created_at, now()), NEW.email_confirmed_at, NEW.last_sign_in_at,
            CASE WHEN v_source = 'scholar_portal' THEN v_campus END)
    ON CONFLICT (user_id) DO UPDATE
      SET email = EXCLUDED.email,
          full_name = COALESCE(EXCLUDED.full_name, public.account_directory.full_name),
          verified_at = EXCLUDED.verified_at,
          last_sign_in_at = EXCLUDED.last_sign_in_at,
          institution_code = COALESCE(public.account_directory.institution_code, EXCLUDED.institution_code);

    IF TG_OP = 'INSERT' THEN
      INSERT INTO public.security_audit_logs (actor_user_id, event, description, metadata)
      VALUES (NULL, 'account.created',
        format('New account created: %s (%s)', lower(COALESCE(NEW.email, '')), CASE WHEN v_source = 'scholar_portal' THEN 'self sign-up' ELSE 'created by an administrator' END),
        jsonb_build_object('user_id', NEW.id, 'source', v_source, 'institution', v_campus));
    ELSIF TG_OP = 'UPDATE' AND OLD.email_confirmed_at IS NULL AND NEW.email_confirmed_at IS NOT NULL THEN
      INSERT INTO public.security_audit_logs (actor_user_id, event, description, metadata)
      VALUES (NULL, 'account.email_verified', format('Email verified: %s', lower(COALESCE(NEW.email, ''))), jsonb_build_object('user_id', NEW.id));
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'account directory sync skipped: %', SQLERRM;
  END;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

-- Fill in the campus for self sign-ups already in the directory, and give unassigned trainees the active campus.
UPDATE public.account_directory d
SET institution_code = (SELECT i.code FROM public.institutions i WHERE i.id = public.signup_institution_id(u.raw_user_meta_data))
FROM auth.users u
WHERE u.id = d.user_id AND d.source = 'scholar_portal' AND d.institution_code IS NULL;

INSERT INTO public.institution_user (institution_id, user_id, is_primary)
SELECT public.signup_institution_id(u.raw_user_meta_data), p.id, true
FROM public.profiles p
JOIN auth.users u ON u.id = p.id
WHERE p.role IN ('applicant', 'scholar')
  AND NOT EXISTS (SELECT 1 FROM public.institution_user iu WHERE iu.user_id = p.id)
  AND public.signup_institution_id(u.raw_user_meta_data) IS NOT NULL
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- 3. Institution boundaries: campus staff see only their own campus.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "Campus staff read unassigned applicants" ON public.profiles;

DROP POLICY IF EXISTS "Institutional administrators read self sign-ups" ON public.account_directory;
CREATE POLICY "Institutional administrators read self sign-ups"
  ON public.account_directory FOR SELECT
  TO authenticated
  USING (
    source = 'scholar_portal'
    AND public.current_user_role() IN ('institutional_administrator', 'registrar')
    AND EXISTS (
      SELECT 1 FROM public.institutions i
      WHERE upper(i.code) = upper(account_directory.institution_code) AND public.has_institution_access(i.id)
    )
  );

-- The System Administrator moves an account to another institution (for example BST -> MIF).
CREATE OR REPLACE FUNCTION public.admin_set_user_institution(p_user_id uuid, p_institution_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name text;
  v_email text;
BEGIN
  IF NOT public.is_system_admin() THEN
    RAISE EXCEPTION 'Only the System Administrator can move an account to another institution.';
  END IF;
  SELECT name INTO v_name FROM public.institutions WHERE id = p_institution_id;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'That institution does not exist.';
  END IF;
  SELECT email INTO v_email FROM public.profiles WHERE id = p_user_id;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'This account has no profile yet.';
  END IF;

  DELETE FROM public.institution_user WHERE user_id = p_user_id AND institution_id <> p_institution_id;
  INSERT INTO public.institution_user (institution_id, user_id, is_primary)
  VALUES (p_institution_id, p_user_id, true)
  ON CONFLICT (institution_id, user_id) DO UPDATE SET is_primary = true;

  INSERT INTO public.security_audit_logs (actor_user_id, institution_id, event, description, metadata)
  VALUES (auth.uid(), p_institution_id, 'account.institution_changed', format('Moved %s to %s', v_email, v_name),
          jsonb_build_object('user_id', p_user_id));
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_user_institution(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_user_institution(uuid, uuid) TO authenticated;

-- Each account's institutions, for the Users page.
CREATE OR REPLACE FUNCTION public.get_user_institutions(p_user_ids uuid[])
RETURNS TABLE (user_id uuid, institution_id uuid, code text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT iu.user_id, iu.institution_id, i.code::text
  FROM public.institution_user iu
  JOIN public.institutions i ON i.id = iu.institution_id
  WHERE iu.user_id = ANY(p_user_ids)
    AND (public.is_system_admin() OR public.has_institution_access(iu.institution_id));
$$;

REVOKE ALL ON FUNCTION public.get_user_institutions(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_user_institutions(uuid[]) TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. Scholarship packages, set up per institution.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.scholarship_packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  name varchar(120) NOT NULL,
  description text,
  is_active boolean NOT NULL DEFAULT true,
  created_by_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, name)
);

ALTER TABLE public.scholarship_packages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Active users read scholarship packages" ON public.scholarship_packages;
CREATE POLICY "Active users read scholarship packages"
  ON public.scholarship_packages FOR SELECT
  TO authenticated
  USING (public.is_active_user());

DROP POLICY IF EXISTS "Campus admins and registrars manage scholarship packages" ON public.scholarship_packages;
CREATE POLICY "Campus admins and registrars manage scholarship packages"
  ON public.scholarship_packages FOR ALL
  TO authenticated
  USING (
    public.is_system_admin()
    OR (public.current_user_role() IN ('institutional_administrator', 'registrar') AND public.has_institution_access(institution_id))
  )
  WITH CHECK (
    public.is_system_admin()
    OR (public.current_user_role() IN ('institutional_administrator', 'registrar') AND public.has_institution_access(institution_id))
  );

-- ---------------------------------------------------------------------------
-- 5. Trainer: Institutional Assessment chart and permission to score trainees of their campus.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.competency_charts') IS NOT NULL THEN
    INSERT INTO public.competency_charts (course_id, name, kind, sort_order)
    SELECT c.id, 'Institutional Assessment', 'custom', 3 FROM public.courses c
    ON CONFLICT (course_id, name) DO NOTHING;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.ensure_default_competency_charts(p_course_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.competency_charts (course_id, name, kind, sort_order)
  VALUES (p_course_id, 'Progress Chart', 'progress', 1),
         (p_course_id, 'Achievement Chart', 'achievement', 2),
         (p_course_id, 'Institutional Assessment', 'custom', 3)
  ON CONFLICT (course_id, name) DO NOTHING;
END;
$$;

DROP POLICY IF EXISTS "Trainers score trainees of their campus" ON public.competency_progress;
CREATE POLICY "Trainers score trainees of their campus"
  ON public.competency_progress FOR ALL
  TO authenticated
  USING (
    public.current_user_role() = 'trainer'
    AND EXISTS (SELECT 1 FROM public.enrollment_applications ea WHERE ea.id = competency_progress.enrollment_application_id AND public.has_institution_access(ea.institution_id))
  )
  WITH CHECK (
    public.current_user_role() = 'trainer'
    AND EXISTS (SELECT 1 FROM public.enrollment_applications ea WHERE ea.id = competency_progress.enrollment_application_id AND public.has_institution_access(ea.institution_id))
  );

DROP POLICY IF EXISTS "Trainers read trainees of their campus" ON public.enrollment_applications;
CREATE POLICY "Trainers read trainees of their campus"
  ON public.enrollment_applications FOR SELECT
  TO authenticated
  USING (
    public.current_user_role() = 'trainer'
    AND application_status = 'confirmed'
    AND public.has_institution_access(institution_id)
  );
