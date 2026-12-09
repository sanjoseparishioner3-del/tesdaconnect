-- Dec 9 client requests
-- 1. Trainees can replace or delete any of their own uploaded documents (for example the
--    front or back of a valid ID), except a document the registrar already verified.
-- 2. A trainee can be confirmed as enrolled once the 4 priority documents are uploaded:
--    Registration Form, PSA Birth Certificate, Valid Government-Issued ID and ID Picture.
--    The other documents can follow later.
-- Safe to run more than once.

-- ---------------------------------------------------------------------------
-- 1. Replace and delete own documents
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_learner_document_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND OLD.user_id = auth.uid()
    AND COALESCE(public.current_user_role()::text, '') IN ('applicant', 'scholar')
    AND OLD.status::text IN ('approved', 'verified') THEN
    RAISE EXCEPTION 'This document is already verified. Ask the registrar to return it before you replace or delete it.';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_learner_document_delete ON public.learner_documents;
CREATE TRIGGER trg_guard_learner_document_delete
  BEFORE DELETE ON public.learner_documents
  FOR EACH ROW EXECUTE FUNCTION public.guard_learner_document_delete();

-- The trainee removes the stored file of a document they deleted or replaced.
DROP POLICY IF EXISTS "Learners delete own unverified learner-documents objects" ON storage.objects;
CREATE POLICY "Learners delete own unverified learner-documents objects"
  ON storage.objects FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'learner-documents'
    AND (storage.foldername(name))[2] = auth.uid()::text
    AND NOT EXISTS (
      SELECT 1 FROM public.learner_documents d
      WHERE d.storage_path = storage.objects.name AND d.status::text IN ('approved', 'verified')
    )
  );

-- ---------------------------------------------------------------------------
-- 2. Priority documents for enrollment
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS enrollment_private;

CREATE OR REPLACE FUNCTION enrollment_private.priority_documents(p_learner_user_id uuid)
RETURNS TABLE (ready boolean, items jsonb)
LANGUAGE sql STABLE SET search_path = ''
AS $$
  WITH required(position, key, legacy_key) AS (
    VALUES (1, 'registration_form', 'registration_form'),
           (2, 'psa_birth_certificate', 'birth_certificate'),
           (3, 'government_id', 'valid_id'),
           (4, 'id_pictures', 'id_photo')
  ), latest AS (
    SELECT r.position, r.key,
      (SELECT d.status::text FROM public.learner_documents d
        WHERE d.user_id = p_learner_user_id AND d.document_type IN (r.key, r.legacy_key)
        ORDER BY d.created_at DESC, d.id DESC LIMIT 1) AS status
    FROM required r
  )
  SELECT bool_and(COALESCE(status IN ('pending', 'approved', 'verified'), false)),
    jsonb_agg(jsonb_build_object('key', key, 'status', CASE
      WHEN status IN ('approved', 'verified') THEN 'Verified'
      WHEN status = 'pending' THEN 'Uploaded'
      WHEN status = 'rejected' THEN 'Returned'
      ELSE 'Missing' END) ORDER BY position)
  FROM latest;
$$;

CREATE OR REPLACE FUNCTION public.get_enrollment_priority(p_application_ids uuid[])
RETURNS TABLE (application_id uuid, ready boolean, items jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT a.id, p.ready, p.items
  FROM public.enrollment_applications a
  CROSS JOIN LATERAL enrollment_private.priority_documents(a.learner_user_id) p
  WHERE a.id = ANY(p_application_ids)
    AND a.archived_at IS NULL
    AND enrollment_private.can_review(a.institution_id);
$$;

REVOKE ALL ON FUNCTION public.get_enrollment_priority(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_enrollment_priority(uuid[]) TO authenticated;

-- Review guard: "Completed" and "Confirmed" now need the 4 priority documents instead of
-- every document. Confirming straight from "submitted" is allowed.
CREATE OR REPLACE FUNCTION enrollment_private.guard_enrollment_transition()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  previous_status text := CASE WHEN TG_OP = 'UPDATE' THEN OLD.application_status::text END;
  next_status text := NEW.application_status::text;
  current_score integer;
  priority_ready boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.completed_at IS NOT NULL AND
    (NEW.completed_at IS DISTINCT FROM OLD.completed_at OR NEW.archived_at IS NULL) THEN
    RAISE EXCEPTION 'A completed enrollment stays in the archive. Start a new course application.';
  END IF;
  IF previous_status IN ('verified', 'confirmed') AND
    (NEW.learner_user_id, NEW.institution_id, NEW.course_id) IS DISTINCT FROM
    (OLD.learner_user_id, OLD.institution_id, OLD.course_id) THEN
    RAISE EXCEPTION 'The learner, campus and course are locked after verification.';
  END IF;
  IF next_status IS NOT DISTINCT FROM previous_status THEN
    RETURN NEW;
  END IF;
  IF previous_status = 'confirmed'
    OR (previous_status = 'verified' AND next_status NOT IN ('confirmed', 'archived'))
    OR previous_status = 'archived' THEN
    RAISE EXCEPTION 'This enrollment cannot be returned or reopened.';
  END IF;
  IF next_status = 'returned' AND (previous_status IS DISTINCT FROM 'submitted' OR length(btrim(COALESCE(NEW.remarks, ''))) < 5) THEN
    RAISE EXCEPTION 'A submitted application and a reason are required to unsubmit.';
  END IF;
  IF next_status IN ('verified', 'confirmed') THEN
    IF NOT enrollment_private.can_review(NEW.institution_id) OR
      (next_status = 'verified' AND previous_status IS DISTINCT FROM 'submitted') OR
      (next_status = 'confirmed' AND COALESCE(previous_status, '') NOT IN ('submitted', 'verified')) THEN
      RAISE EXCEPTION 'Open the submitted student details and verify requirements before confirming.';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM enrollment_private.review_views reviewed
      LEFT JOIN public.learner_profiles p ON p.user_id = NEW.learner_user_id
      WHERE reviewed.application_id = OLD.id AND reviewed.reviewer_id = auth.uid()
        AND reviewed.application_version = OLD.version
        AND reviewed.profile_version IS NOT DISTINCT FROM p.version
        AND reviewed.viewed_at >= now() - interval '30 minutes'
    ) THEN
      RAISE EXCEPTION 'Open the current student details before making an enrollment decision.';
    END IF;
    SELECT pd.ready INTO priority_ready FROM enrollment_private.priority_documents(NEW.learner_user_id) pd;
    IF NOT COALESCE(priority_ready, false) THEN
      RAISE EXCEPTION 'Upload the 4 priority documents first: Registration Form, PSA Birth Certificate, Valid Government-Issued ID and ID Picture.';
    END IF;
    SELECT r.score INTO current_score FROM enrollment_private.readiness(NEW) r;
    NEW.record_completeness := current_score;
  ELSIF next_status = 'submitted' THEN
    NEW.remarks := NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- Confirm enrollment: allowed from "submitted" or "completed" once the 4 priority documents are in.
CREATE OR REPLACE FUNCTION public.confirm_enrollment_application(p_application_id uuid, p_accept_next_batch boolean DEFAULT false)
RETURNS public.enrollment_applications
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_app public.enrollment_applications;
  v_inst public.institutions;
  v_year text := to_char(now(), 'YYYY');
  v_prefix text;
  v_next_seq integer;
  v_scholar_id text;
  v_caller_role public.app_role;
  v_has_batches boolean := false;
  v_batch public.training_batches;
  v_batch_count integer;
  v_prev_name text;
  v_ready boolean;
  v_from_status text;
BEGIN
  v_caller_role := public.current_user_role();
  IF v_caller_role NOT IN ('registrar', 'institutional_administrator', 'system_administrator') THEN
    RAISE EXCEPTION 'Forbidden: only Registrar or authorized Administrator may confirm enrollments.';
  END IF;

  SELECT * INTO v_app
  FROM public.enrollment_applications
  WHERE id = p_application_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Enrollment application not found.';
  END IF;

  IF NOT public.has_institution_access(v_app.institution_id) THEN
    RAISE EXCEPTION 'Forbidden: application belongs to another institution.';
  END IF;

  IF v_app.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Archived applications cannot be confirmed.';
  END IF;

  IF v_app.scholar_id IS NOT NULL THEN
    RETURN v_app;
  END IF;

  IF v_app.application_status::text NOT IN ('submitted', 'verified') THEN
    RAISE EXCEPTION 'Only a submitted application can be confirmed.';
  END IF;

  SELECT pd.ready INTO v_ready FROM enrollment_private.priority_documents(v_app.learner_user_id) pd;
  IF NOT COALESCE(v_ready, false) THEN
    RAISE EXCEPTION 'Upload the 4 priority documents first: Registration Form, PSA Birth Certificate, Valid Government-Issued ID and ID Picture.';
  END IF;
  v_from_status := v_app.application_status::text;

  -- First come, first served: choose the first open batch of the scholar's course.
  IF v_app.course_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(v_app.course_id::text, 0));

    SELECT EXISTS (
      SELECT 1 FROM public.training_batches b
      WHERE b.institution_id = v_app.institution_id AND b.course_id = v_app.course_id
        AND b.archived_at IS NULL AND b.status IN ('upcoming', 'in_training')
    ) INTO v_has_batches;

    IF v_has_batches THEN
      SELECT b.* INTO v_batch
      FROM public.training_batches b
      WHERE b.institution_id = v_app.institution_id AND b.course_id = v_app.course_id
        AND b.archived_at IS NULL AND b.status IN ('upcoming', 'in_training')
        AND (
          SELECT count(*) FROM public.enrollment_applications ea
          WHERE ea.training_batch_id = b.id AND ea.application_status = 'confirmed' AND ea.archived_at IS NULL
        ) < b.capacity
      ORDER BY b.school_year DESC NULLS LAST, b.batch_number ASC NULLS LAST, b.created_at ASC
      LIMIT 1;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'ALL_BATCHES_FULL: Every open batch for this course is full. You cannot confirm more scholars now. Return this registration with a message to apply again when a new batch opens.';
      END IF;

      IF NOT p_accept_next_batch AND v_batch.batch_number IS NOT NULL THEN
        SELECT count(*) INTO v_batch_count FROM public.enrollment_applications ea
        WHERE ea.training_batch_id = v_batch.id AND ea.application_status = 'confirmed' AND ea.archived_at IS NULL;

        IF v_batch_count = 0 THEN
          SELECT b2.name INTO v_prev_name
          FROM public.training_batches b2
          WHERE b2.institution_id = v_batch.institution_id AND b2.course_id = v_batch.course_id
            AND b2.school_year IS NOT DISTINCT FROM v_batch.school_year
            AND b2.batch_number < v_batch.batch_number
            AND b2.archived_at IS NULL AND b2.status IN ('upcoming', 'in_training')
          ORDER BY b2.batch_number DESC LIMIT 1;

          IF v_prev_name IS NOT NULL THEN
            RAISE EXCEPTION 'BATCH_NEXT: % is full. Continue and assign this scholar to %?', v_prev_name, v_batch.name;
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  SELECT * INTO v_inst
  FROM public.institutions
  WHERE id = v_app.institution_id
  FOR UPDATE;

  v_prefix := upper(v_inst.code) || '-' || v_year || '-';

  SELECT COALESCE(MAX(CAST(substring(scholar_id FROM '[0-9]{4}$') AS integer)), 0) + 1
  INTO v_next_seq
  FROM public.enrollment_applications
  WHERE scholar_id LIKE v_prefix || '%';

  v_scholar_id := v_prefix || lpad(v_next_seq::text, 4, '0');

  UPDATE public.enrollment_applications
  SET
    application_status = 'confirmed',
    verified_at = COALESCE(verified_at, now()),
    confirmed_at = now(),
    scholar_id = v_scholar_id,
    training_batch_id = COALESCE(v_batch.id, training_batch_id)
  WHERE id = v_app.id
  RETURNING * INTO v_app;

  -- Promote applicant role -> scholar automatically if still applicant
  UPDATE public.profiles
  SET role = 'scholar'
  WHERE id = v_app.learner_user_id
    AND role = 'applicant';

  INSERT INTO public.enrollment_status_histories (
    enrollment_application_id,
    reference_no,
    from_status,
    to_status,
    actor_user_id,
    reason
  ) VALUES (
    v_app.id,
    v_app.reference_no,
    v_from_status,
    'confirmed',
    auth.uid(),
    'Confirmed by Registrar with scholar ID ' || v_scholar_id
      || CASE WHEN v_batch.id IS NOT NULL THEN ' and placed in ' || v_batch.code ELSE '' END
  );

  RETURN v_app;
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_enrollment_application(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_enrollment_application(uuid, boolean) TO authenticated;
