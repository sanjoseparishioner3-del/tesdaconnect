-- Fix: the trainee's "Registration form" percentage dropped (for example 100% to 87%) once the
-- registrar verified or confirmed the enrollment. record_completeness holds how much of the
-- MIS 03-01 registration form is filled in, but the review guard overwrote it with the overall
-- checklist score (form + documents). The guard no longer touches it, and the confirmed or
-- verified applications whose form is complete get their 100% back.
-- Safe to run more than once.

CREATE OR REPLACE FUNCTION enrollment_private.guard_enrollment_transition()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  previous_status text := CASE WHEN TG_OP = 'UPDATE' THEN OLD.application_status::text END;
  next_status text := NEW.application_status::text;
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
  ELSIF next_status = 'submitted' THEN
    NEW.remarks := NULL;
  END IF;
  RETURN NEW;
END;
$$;

UPDATE public.enrollment_applications a
SET record_completeness = 100
WHERE a.archived_at IS NULL
  AND a.application_status::text IN ('verified', 'confirmed')
  AND a.record_completeness < 100
  AND EXISTS (
    SELECT 1 FROM enrollment_private.readiness(a) r,
      jsonb_array_elements(r.requirements) item
    WHERE item->>'key' = 'registration_form' AND item->>'status' = 'Complete'
  );
