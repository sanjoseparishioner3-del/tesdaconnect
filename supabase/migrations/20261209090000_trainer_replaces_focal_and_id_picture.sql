-- Dec 9 client changes.
--  1. Focal Person is merged into Trainer. Every Focal Person account becomes a Trainer, and a Trainer can do
--     everything a Focal Person could (charts, units, tasks, scoring, operational documents, reports).
--     The system's roles are now: System Administrator, Institutional Administrator, Registrar, Trainer, Trainee.
--  2. Trainees can save or change their 1x1 ID picture at any time (shown on the Digital ID).
-- Run AFTER 20261206_203000_client_changes_dec6.sql. Safe to run more than once.

-- 1a. Existing Focal Person accounts become Trainers.
UPDATE public.profiles SET role = 'trainer' WHERE role = 'focal_person';

-- 1b. Nobody can be given the Focal Person role anymore: it is turned into Trainer automatically.
CREATE OR REPLACE FUNCTION public.focal_person_becomes_trainer()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.role = 'focal_person' THEN
    NEW.role := 'trainer';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_focal_person_becomes_trainer ON public.profiles;
CREATE TRIGGER trg_focal_person_becomes_trainer
  BEFORE INSERT OR UPDATE OF role ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.focal_person_becomes_trainer();

-- 1c. Every database rule written for the Focal Person now also applies to Trainers:
--     for access checks, a Trainer is treated exactly like the former Focal Person.
CREATE OR REPLACE FUNCTION public.current_user_role()
RETURNS public.app_role
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE WHEN p.role = 'trainer' THEN 'focal_person'::public.app_role ELSE p.role END
  FROM public.profiles p
  WHERE p.id = auth.uid()
    AND p.account_status = 'active'
  LIMIT 1;
$$;

-- Rules written only for Trainers (before the merge) keep working: a Trainer now reads as focal_person
-- in current_user_role(), so give those rules the same access for focal_person.
DROP POLICY IF EXISTS "Trainers score trainees of their campus" ON public.competency_progress;
CREATE POLICY "Trainers score trainees of their campus"
  ON public.competency_progress FOR ALL
  TO authenticated
  USING (
    public.current_user_role() IN ('trainer', 'focal_person')
    AND EXISTS (SELECT 1 FROM public.enrollment_applications ea WHERE ea.id = competency_progress.enrollment_application_id AND public.has_institution_access(ea.institution_id))
  )
  WITH CHECK (
    public.current_user_role() IN ('trainer', 'focal_person')
    AND EXISTS (SELECT 1 FROM public.enrollment_applications ea WHERE ea.id = competency_progress.enrollment_application_id AND public.has_institution_access(ea.institution_id))
  );

DROP POLICY IF EXISTS "Trainers read trainees of their campus" ON public.enrollment_applications;
CREATE POLICY "Trainers read trainees of their campus"
  ON public.enrollment_applications FOR SELECT
  TO authenticated
  USING (
    public.current_user_role() IN ('trainer', 'focal_person')
    AND application_status = 'confirmed'
    AND public.has_institution_access(institution_id)
  );

-- 1d. Announcements sent to Trainers also reach the former Focal Person rule set (Trainers read as it now).
DO $$
BEGIN
  UPDATE public.announcements
  SET target_roles = array_append(target_roles, 'focal_person')
  WHERE 'trainer' = ANY(target_roles) AND NOT ('focal_person' = ANY(target_roles));
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Older announcements were not updated: %', SQLERRM;
END $$;

-- 2. The trainee saves or changes their own ID picture (a small square JPEG or PNG).
CREATE OR REPLACE FUNCTION public.update_own_id_picture(p_data_url text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_active_user() THEN
    RAISE EXCEPTION 'Sign in to change your ID picture.';
  END IF;
  IF p_data_url IS NULL OR p_data_url !~ '^data:image/(jpeg|jpg|png);base64,' THEN
    RAISE EXCEPTION 'Choose a JPG or PNG picture.';
  END IF;
  IF length(p_data_url) > 1500000 THEN
    RAISE EXCEPTION 'The picture is too large. Choose a smaller one.';
  END IF;

  UPDATE public.learner_profiles SET id_picture_url = p_data_url WHERE user_id = auth.uid();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Save your registration form first, then add your ID picture.';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.update_own_id_picture(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_own_id_picture(text) TO authenticated;
