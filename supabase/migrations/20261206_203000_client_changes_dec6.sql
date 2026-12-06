-- Client Changes (Dec 6):
-- 1. Announcements: allow 'trainer' in target_roles; enforce strict recipient-role visibility
--    (only checked roles receive/read, plus authors & campus/system admins for management);
--    include 'trainer' in push notification recipients and batch roster access.
-- 2. Courses & Training Batches: enforce campus isolation on SELECT for non-System Administrators
--    who belong to an institution (while keeping TESDA Viewer & unassigned intake applicants working).
-- 3. Storage: allow authorized campus staff to UPDATE and DELETE course-materials and
--    announcement-attachments objects when editing or deleting materials/announcements.
-- 4. Users & Roles: add RPC public.admin_assign_user_role_and_institution so System Administrator
--    can assign BOTH role and institution, while Institutional Administrator can ONLY assign
--    non-System-Admin roles within their own institution and cannot move accounts across institutions.
--
-- Safe to run multiple times in Supabase SQL Editor.

BEGIN;

-- ============================================================================
-- 1. ANNOUNCEMENTS: TRAINER TARGET ROLE + STRICT RECIPIENT VISIBILITY + EDIT/DELETE
-- ============================================================================

CREATE OR REPLACE FUNCTION public.guard_announcement_roles()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role public.app_role;
BEGIN
  IF auth.role() = 'service_role' OR session_user IN ('postgres', 'supabase_admin') OR auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  v_role := public.current_user_role();

  IF v_role NOT IN ('system_administrator', 'institutional_administrator', 'registrar') THEN
    RAISE EXCEPTION 'Forbidden: only Administrators or Registrars may publish or modify announcements.';
  END IF;

  IF NEW.target_roles IS NULL OR COALESCE(array_length(NEW.target_roles, 1), 0) = 0 THEN
    RAISE EXCEPTION 'Announcement must specify at least one allowed recipient role.';
  END IF;

  IF NOT (NEW.target_roles <@ ARRAY['scholar', 'applicant', 'focal_person', 'registrar', 'trainer']::text[]) THEN
    RAISE EXCEPTION 'Invalid target role in announcement.';
  END IF;

  -- Registrar can send to Focal Person, Trainer, and Scholars/Applicants
  IF v_role = 'registrar' THEN
    IF NOT (NEW.target_roles <@ ARRAY['scholar', 'applicant', 'focal_person', 'trainer']::text[]) THEN
      RAISE EXCEPTION 'Forbidden: Registrars may only send announcements to Focal Persons, Trainers, and Scholars/Students.';
    END IF;
  END IF;

  -- Non-system administrators can only publish/edit announcements for their own institution
  IF v_role <> 'system_administrator' THEN
    IF NEW.institution_id IS NULL OR NOT public.has_institution_access(NEW.institution_id) THEN
      RAISE EXCEPTION 'Forbidden: announcements must belong to your assigned institution.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- Replace permissive FOR ALL policy on announcements with explicit INSERT / UPDATE / DELETE
-- policies so FOR ALL does not grant SELECT access to unchecked Registrar accounts.
DROP POLICY IF EXISTS "Admins and registrars publish scoped announcements" ON public.announcements;
DROP POLICY IF EXISTS "Admins and registrars insert scoped announcements" ON public.announcements;
DROP POLICY IF EXISTS "Admins and authors update scoped announcements" ON public.announcements;
DROP POLICY IF EXISTS "Admins and authors delete scoped announcements" ON public.announcements;
DROP POLICY IF EXISTS "Authorized users read announcements matching audience and campus" ON public.announcements;
DROP POLICY IF EXISTS "Authorized users read announcements matching target roles and campus" ON public.announcements;

CREATE POLICY "Authorized users read announcements matching target roles and campus"
  ON public.announcements FOR SELECT
  TO authenticated
  USING (
    public.is_active_user() AND (
      public.is_system_admin()
      OR (
        public.current_user_role() = 'institutional_administrator'
        AND (institution_id IS NULL OR public.has_institution_access(institution_id))
      )
      OR author_user_id = auth.uid()
      OR (
        is_draft = false
        AND archived_at IS NULL
        AND (published_at IS NULL OR published_at <= now())
        AND (expires_at IS NULL OR expires_at > now())
        AND (
          institution_id IS NULL
          OR public.has_institution_access(institution_id)
          OR EXISTS (
            SELECT 1 FROM public.enrollment_applications ea
            WHERE ea.learner_user_id = auth.uid()
              AND ea.institution_id = announcements.institution_id
              AND ea.archived_at IS NULL
          )
        )
        AND (
          (public.current_user_role() IN ('registrar', 'focal_person', 'trainer') AND public.current_user_role()::text = ANY(target_roles))
          OR (public.current_user_role() IN ('scholar', 'applicant') AND (target_roles && ARRAY['scholar', 'applicant']::text[]))
        )
      )
    )
  );

CREATE POLICY "Admins and registrars insert scoped announcements"
  ON public.announcements FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_system_admin()
    OR (
      public.current_user_role() IN ('institutional_administrator', 'registrar')
      AND institution_id IS NOT NULL
      AND public.has_institution_access(institution_id)
    )
  );

CREATE POLICY "Admins and authors update scoped announcements"
  ON public.announcements FOR UPDATE
  TO authenticated
  USING (
    public.is_system_admin()
    OR (
      public.current_user_role() = 'institutional_administrator'
      AND institution_id IS NOT NULL
      AND public.has_institution_access(institution_id)
    )
    OR (
      public.current_user_role() = 'registrar'
      AND author_user_id = auth.uid()
      AND institution_id IS NOT NULL
      AND public.has_institution_access(institution_id)
    )
  )
  WITH CHECK (
    public.is_system_admin()
    OR (
      public.current_user_role() = 'institutional_administrator'
      AND institution_id IS NOT NULL
      AND public.has_institution_access(institution_id)
    )
    OR (
      public.current_user_role() = 'registrar'
      AND author_user_id = auth.uid()
      AND institution_id IS NOT NULL
      AND public.has_institution_access(institution_id)
    )
  );

CREATE POLICY "Admins and authors delete scoped announcements"
  ON public.announcements FOR DELETE
  TO authenticated
  USING (
    public.is_system_admin()
    OR (
      public.current_user_role() = 'institutional_administrator'
      AND institution_id IS NOT NULL
      AND public.has_institution_access(institution_id)
    )
    OR (
      public.current_user_role() = 'registrar'
      AND author_user_id = auth.uid()
      AND institution_id IS NOT NULL
      AND public.has_institution_access(institution_id)
    )
  );

-- Update batch-scoped restrictive policy to include assigned batch trainers
DROP POLICY IF EXISTS "Batch announcements require roster access" ON public.announcements;

CREATE POLICY "Batch announcements require roster access"
  ON public.announcements
  AS RESTRICTIVE
  FOR SELECT
  TO authenticated
  USING (
    training_batch_id IS NULL
    OR public.is_system_admin()
    OR author_user_id = auth.uid()
    OR (
      public.current_user_role() IN ('institutional_administrator', 'registrar', 'focal_person')
      AND (institution_id IS NULL OR public.has_institution_access(institution_id))
    )
    OR (
      public.current_user_role() = 'trainer'
      AND (
        EXISTS (
          SELECT 1
          FROM public.batch_trainers bt
          WHERE bt.training_batch_id = announcements.training_batch_id
            AND bt.trainer_user_id = auth.uid()
        )
        OR (institution_id IS NOT NULL AND public.has_institution_access(institution_id))
      )
    )
    OR EXISTS (
      SELECT 1
      FROM public.enrollment_applications ea
      WHERE ea.learner_user_id = auth.uid()
        AND ea.training_batch_id = announcements.training_batch_id
        AND ea.application_status = 'confirmed'
        AND ea.archived_at IS NULL
    )
  );

-- Include Trainer in push notification recipients when 'trainer' is checked in target_roles
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'enrollment_private') THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION enrollment_private.announcement_push_recipient(
        p_announcement_id uuid,
        p_user_id uuid
      )
      RETURNS boolean
      LANGUAGE sql
      STABLE
      SECURITY DEFINER
      SET search_path = public, pg_temp
      AS $inner$
        SELECT EXISTS (
          SELECT 1
          FROM public.announcements a
          JOIN public.profiles p ON p.id = p_user_id AND p.account_status = 'active'
          WHERE a.id = p_announcement_id
            AND a.is_draft = false
            AND a.archived_at IS NULL
            AND (a.institution_id IS NULL OR EXISTS (
              SELECT 1 FROM public.institution_user iu
              WHERE iu.user_id = p.id AND iu.institution_id = a.institution_id
            ))
            AND (
              (p.role IN ('registrar', 'focal_person', 'trainer') AND p.role::text = ANY(a.target_roles))
              OR (p.role IN ('scholar', 'applicant') AND a.target_roles && ARRAY['scholar', 'applicant']::text[])
            )
            AND (a.training_batch_id IS NULL OR EXISTS (
              SELECT 1 FROM public.enrollment_applications ea
              WHERE ea.learner_user_id = p.id
                AND ea.training_batch_id = a.training_batch_id
                AND ea.application_status = 'confirmed'
                AND ea.archived_at IS NULL
            ) OR (
              p.role = 'trainer' AND EXISTS (
                SELECT 1 FROM public.batch_trainers bt
                WHERE bt.training_batch_id = a.training_batch_id
                  AND bt.trainer_user_id = p.id
              )
            ))
        );
      $inner$;
    $fn$;
  END IF;
END;
$$;

-- ============================================================================
-- 2. COURSES & TRAINING BATCHES: CAMPUS BOUNDARY ISOLATION
-- ============================================================================

DROP POLICY IF EXISTS "Authenticated active users read courses" ON public.courses;

CREATE POLICY "Authenticated active users read courses"
  ON public.courses FOR SELECT
  TO authenticated
  USING (
    public.is_active_user()
    AND (
      public.is_system_admin()
      OR (public.current_user_role() = 'tesda_viewer' AND is_active = true)
      OR public.has_institution_access(institution_id)
      OR (
        public.current_user_role() = 'applicant'
        AND is_active = true
        AND NOT EXISTS (
          SELECT 1 FROM public.institution_user iu WHERE iu.user_id = auth.uid()
        )
      )
    )
  );

DROP POLICY IF EXISTS "Active users view institutional schedules" ON public.training_batches;

CREATE POLICY "Active users view institutional schedules"
  ON public.training_batches FOR SELECT
  TO authenticated
  USING (
    public.is_active_user()
    AND (
      public.is_system_admin()
      OR (public.current_user_role() = 'tesda_viewer' AND archived_at IS NULL)
      OR public.has_institution_access(institution_id)
      OR (
        public.current_user_role() = 'applicant'
        AND archived_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM public.institution_user iu WHERE iu.user_id = auth.uid()
        )
      )
    )
  );

-- ============================================================================
-- 3. STORAGE POLICIES: UPDATE & DELETE FOR COURSE MATERIALS & ANNOUNCEMENTS
-- ============================================================================

DROP POLICY IF EXISTS "Staff update course materials" ON storage.objects;
DROP POLICY IF EXISTS "Staff delete course materials" ON storage.objects;
DROP POLICY IF EXISTS "Admins and registrars update announcement attachments" ON storage.objects;
DROP POLICY IF EXISTS "Admins and registrars delete announcement attachments" ON storage.objects;

CREATE POLICY "Staff update course materials"
  ON storage.objects FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'course-materials'
    AND (
      public.is_system_admin()
      OR (
        public.current_user_role() IN ('institutional_administrator', 'focal_person', 'trainer')
        AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
        AND EXISTS (
          SELECT 1 FROM public.courses c
          WHERE c.id = ((storage.foldername(name))[1])::uuid
            AND public.has_institution_access(c.institution_id)
        )
      )
    )
  );

CREATE POLICY "Staff delete course materials"
  ON storage.objects FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'course-materials'
    AND (
      public.is_system_admin()
      OR (
        public.current_user_role() IN ('institutional_administrator', 'focal_person', 'trainer')
        AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
        AND EXISTS (
          SELECT 1 FROM public.courses c
          WHERE c.id = ((storage.foldername(name))[1])::uuid
            AND public.has_institution_access(c.institution_id)
        )
      )
    )
  );

CREATE POLICY "Admins and registrars update announcement attachments"
  ON storage.objects FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'announcement-attachments'
    AND (
      public.is_system_admin()
      OR (
        public.current_user_role() IN ('institutional_administrator', 'registrar')
        AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
        AND public.has_institution_access(((storage.foldername(name))[1])::uuid)
      )
    )
  );

CREATE POLICY "Admins and registrars delete announcement attachments"
  ON storage.objects FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'announcement-attachments'
    AND (
      public.is_system_admin()
      OR (
        public.current_user_role() IN ('institutional_administrator', 'registrar')
        AND (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
        AND public.has_institution_access(((storage.foldername(name))[1])::uuid)
      )
    )
  );

-- ============================================================================
-- 4. USERS & ROLES: SYSTEM ADMIN ASSIGNS ROLE + INSTITUTION;
--    INSTITUTIONAL ADMIN ASSIGNS ROLES ONLY WITHIN OWN INSTITUTION
-- ============================================================================

CREATE OR REPLACE FUNCTION public.prevent_self_privilege_escalation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.role() = 'service_role'
     OR session_user IN ('postgres', 'supabase_admin')
     OR current_setting('tesda.allow_password_reset', true) = '1'
     OR current_setting('tesda.allow_admin_role_rpc', true) = '1' THEN
    RETURN NEW;
  END IF;

  IF NOT public.is_system_admin() THEN
    IF NEW.role IS DISTINCT FROM OLD.role THEN
      RAISE EXCEPTION 'Forbidden: users cannot modify their own or others authorization role.';
    END IF;
    IF NEW.account_status IS DISTINCT FROM OLD.account_status THEN
      RAISE EXCEPTION 'Forbidden: only authorized administrators may change account_status.';
    END IF;
    IF NEW.password_expiry_exempt IS DISTINCT FROM OLD.password_expiry_exempt THEN
      RAISE EXCEPTION 'Forbidden: cannot modify password expiry exemption.';
    END IF;
    IF NEW.password_expires_at IS DISTINCT FROM OLD.password_expires_at THEN
      RAISE EXCEPTION 'Forbidden: cannot modify password expiration directly.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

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

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'account_directory') THEN
      UPDATE public.account_directory
      SET role = p_role
      WHERE user_id = p_user_id;
    END IF;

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

REVOKE ALL ON FUNCTION public.admin_assign_user_role_and_institution(uuid, public.app_role, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_assign_user_role_and_institution(uuid, public.app_role, uuid) TO authenticated;

COMMIT;
