-- Dec 11 client requests
-- 1. Fix: "Save Role & Institution" failed whenever the role changed. The function also tried to
--    update a role column in account_directory, but that table has no role column. Moving an
--    account to another institution worked because it does not reach that step.
-- 2. Trainers can no longer register (add) a course qualification. Administrators still can.
--    Trainers keep managing learning materials.
-- Safe to run more than once.

CREATE OR REPLACE FUNCTION public.admin_assign_user_role_and_institution(
  p_user_id uuid,
  p_role public.app_role DEFAULT NULL,
  p_institution_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_role public.app_role;
  v_target_role public.app_role;
  v_target_email text;
  v_same_institution boolean;
  v_current_inst_id uuid;
BEGIN
  IF NOT public.is_active_user() THEN
    RAISE EXCEPTION 'Forbidden: active administrator session required.';
  END IF;

  v_caller_role := public.current_user_role();
  IF v_caller_role NOT IN ('system_administrator', 'institutional_administrator') THEN
    RAISE EXCEPTION 'Only an administrator can assign roles.';
  END IF;

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'Choose an account first.';
  END IF;

  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'You cannot change your own role or institution.';
  END IF;

  SELECT role, email INTO v_target_role, v_target_email
  FROM public.profiles
  WHERE id = p_user_id;

  IF v_target_role IS NULL THEN
    RAISE EXCEPTION 'Account not found.';
  END IF;

  IF v_caller_role = 'institutional_administrator' THEN
    IF v_target_role = 'system_administrator' OR p_role = 'system_administrator' THEN
      RAISE EXCEPTION 'Institutional Administrators cannot assign or modify System Administrator accounts.';
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM public.institution_user iu
      WHERE iu.user_id = p_user_id
        AND public.has_institution_access(iu.institution_id)
    ) INTO v_same_institution;

    IF NOT v_same_institution THEN
      RAISE EXCEPTION 'Institutional Administrators can only assign roles for accounts within their own institution.';
    END IF;

    IF p_institution_id IS NOT NULL THEN
      SELECT iu.institution_id INTO v_current_inst_id
      FROM public.institution_user iu
      WHERE iu.user_id = p_user_id AND iu.is_primary = true
      LIMIT 1;

      IF v_current_inst_id IS DISTINCT FROM p_institution_id THEN
        RAISE EXCEPTION 'Only the System Administrator can assign or move an account to another institution.';
      END IF;
    END IF;
  END IF;

  -- System Administrator can assign/move institution
  IF v_caller_role = 'system_administrator' AND p_institution_id IS NOT NULL THEN
    PERFORM public.admin_set_user_institution(p_user_id, p_institution_id);
  END IF;

  -- Update role when requested and different
  IF p_role IS NOT NULL AND p_role IS DISTINCT FROM v_target_role THEN
    PERFORM set_config('tesda.allow_admin_role_rpc', '1', true);

    UPDATE public.profiles
    SET role = p_role
    WHERE id = p_user_id;
    PERFORM set_config('tesda.allow_admin_role_rpc', '0', true);


    INSERT INTO public.security_audit_logs (actor_user_id, institution_id, event, description, metadata)
    VALUES (
      auth.uid(),
      COALESCE(
        p_institution_id,
        (SELECT iu.institution_id FROM public.institution_user iu WHERE iu.user_id = p_user_id AND iu.is_primary = true LIMIT 1)
      ),
      'admin_user_role_updated',
      format('Updated role for %s from %s to %s', COALESCE(v_target_email, p_user_id::text), v_target_role, p_role),
      jsonb_build_object('target_user_id', p_user_id, 'previous_role', v_target_role, 'new_role', p_role)
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_assign_user_role_and_institution(uuid, public.app_role, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_assign_user_role_and_institution(uuid, public.app_role, uuid) TO authenticated;

-- Trainers (shown as focal_person to access checks) cannot add courses.
DROP POLICY IF EXISTS "Only administrators register courses" ON public.courses;
CREATE POLICY "Only administrators register courses"
  ON public.courses AS RESTRICTIVE FOR INSERT
  TO authenticated
  WITH CHECK (COALESCE(public.current_user_role()::text, '') <> 'focal_person');
