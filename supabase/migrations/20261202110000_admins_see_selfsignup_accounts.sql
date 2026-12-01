-- Campus administrators and registrars must also see people who registered themselves.
-- A new applicant has no campus yet, so the normal "same campus" rule hid them.
-- Rule added: an Institutional Administrator or Registrar can read applicants who are not assigned to
-- any campus yet, and the sign-up directory entries of people who created their own account.
-- Safe to run more than once.

DROP POLICY IF EXISTS "Campus staff read unassigned applicants" ON public.profiles;
CREATE POLICY "Campus staff read unassigned applicants"
  ON public.profiles FOR SELECT
  TO authenticated
  USING (
    role = 'applicant'
    AND public.current_user_role() IN ('institutional_administrator', 'registrar')
    AND NOT EXISTS (SELECT 1 FROM public.institution_user iu WHERE iu.user_id = profiles.id)
  );

DROP POLICY IF EXISTS "Institutional administrators read self sign-ups" ON public.account_directory;
CREATE POLICY "Institutional administrators read self sign-ups"
  ON public.account_directory FOR SELECT
  TO authenticated
  USING (source = 'scholar_portal' AND public.current_user_role() = 'institutional_administrator');
