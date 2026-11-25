-- Enrollment defense review, verified learner records and reusable learner accounts.
CREATE SCHEMA IF NOT EXISTS enrollment_private;
REVOKE ALL ON SCHEMA enrollment_private FROM PUBLIC, anon, authenticated;

ALTER TABLE public.enrollment_applications ADD COLUMN IF NOT EXISTS completed_at timestamptz;

CREATE TABLE IF NOT EXISTS enrollment_private.review_views (
  application_id uuid NOT NULL REFERENCES public.enrollment_applications(id) ON DELETE CASCADE,
  reviewer_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  application_version integer NOT NULL,
  profile_version integer,
  viewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (application_id, reviewer_id)
);
ALTER TABLE enrollment_private.review_views ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION enrollment_private.can_review(p_institution_id uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND COALESCE(public.current_user_role() IN ('registrar', 'institutional_administrator', 'system_administrator'), false)
    AND COALESCE(public.has_institution_access(p_institution_id), false);
$$;

CREATE OR REPLACE FUNCTION enrollment_private.readiness(p_application public.enrollment_applications)
RETURNS TABLE (score integer, requirements jsonb)
LANGUAGE sql STABLE SET search_path = ''
AS $$
  WITH profile AS (
    SELECT to_jsonb(p) AS fields FROM public.learner_profiles p WHERE p.user_id = p_application.learner_user_id
  ), form AS (
    SELECT COALESCE(array_agg(requirement.label ORDER BY requirement.position)
      FILTER (WHERE NOT requirement.present), ARRAY[]::text[]) AS missing
    FROM (SELECT (SELECT fields FROM profile) AS fields) p
    CROSS JOIN LATERAL (VALUES
      (1, 'Entry date', p.fields->>'entry_date' IS NOT NULL),
      (2, 'First name', COALESCE(length(btrim(p.fields->>'first_name')) >= 2, false)),
      (3, 'Last name', COALESCE(length(btrim(p.fields->>'last_name')) >= 2, false)),
      (4, 'Street address', COALESCE(length(btrim(p.fields->>'address_line')) >= 3, false)),
      (5, 'Barangay', COALESCE(length(btrim(p.fields->>'barangay')) >= 2, false)),
      (6, 'City or municipality', COALESCE(length(btrim(p.fields->>'city_municipality')) >= 2, false)),
      (7, 'Province', COALESCE(length(btrim(p.fields->>'province')) >= 2, false)),
      (8, 'Region', COALESCE(length(btrim(p.fields->>'region')) >= 2, false)),
      (9, 'Contact number', COALESCE(length(btrim(p.fields->>'contact_number')) >= 7, false)),
      (10, 'Nationality', COALESCE(length(btrim(p.fields->>'nationality')) >= 2, false)),
      (11, 'Sex', COALESCE(lower(btrim(p.fields->>'sex')) IN ('male', 'female'), false)),
      (12, 'Civil status', COALESCE(length(btrim(p.fields->>'civil_status')) >= 2, false)),
      (13, 'Employment status', COALESCE(length(btrim(p.fields->>'employment_status')) >= 2, false)),
      (14, 'Birthdate', p.fields->>'birthdate' IS NOT NULL),
      (15, 'Educational attainment', COALESCE(length(btrim(p.fields->>'educational_attainment')) >= 2, false)),
      (16, 'Parent or guardian name', COALESCE(length(btrim(p.fields->>'guardian_name')) >= 2, false)),
      (17, 'Parent or guardian address', COALESCE(length(btrim(p.fields->>'guardian_address')) >= 3, false)),
      (18, 'Training program', p_application.course_id IS NOT NULL),
      (19, 'Privacy consent', COALESCE((p.fields->>'privacy_consent')::boolean, false)),
      (20, 'Learner classification', CASE WHEN jsonb_typeof(p.fields->'classifications') = 'array'
        THEN jsonb_array_length(p.fields->'classifications') > 0 ELSE false END)
    ) AS requirement(position, label, present)
  ), documents AS (
    SELECT required.position, required.key,
      CASE
        WHEN bool_or(d.status::text IN ('approved', 'verified')) THEN 'Complete'
        WHEN bool_or(d.status::text = 'pending') THEN 'Needs approval'
        WHEN bool_or(d.status::text = 'rejected') THEN 'Needs replacement'
        ELSE 'Missing'
      END AS status
    FROM (VALUES (2, 'psa_birth_certificate', 'birth_certificate'),
                 (3, 'government_id', 'valid_id')) required(position, key, legacy_key)
    LEFT JOIN public.learner_documents d ON d.user_id = p_application.learner_user_id
      AND d.document_type IN (required.key, required.legacy_key)
    GROUP BY required.position, required.key
  ), checklist AS (
    SELECT 1 AS position, 'registration_form' AS key,
      CASE WHEN cardinality(form.missing) = 0 THEN 'Complete' ELSE 'Incomplete' END AS status,
      form.missing, 40 AS weight
    FROM form
    UNION ALL
    SELECT position, key, status, ARRAY[]::text[], 30 FROM documents
  )
  SELECT COALESCE(sum(weight) FILTER (WHERE status = 'Complete'), 0)::integer,
    jsonb_agg(jsonb_build_object('key', key, 'status', status, 'missing_fields', missing) ORDER BY position)
  FROM checklist;
$$;

CREATE OR REPLACE FUNCTION public.get_enrollment_readiness(p_application_ids uuid[])
RETURNS TABLE (application_id uuid, score integer, requirements jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT a.id, r.score, r.requirements
  FROM public.enrollment_applications a
  CROSS JOIN LATERAL enrollment_private.readiness(a) r
  WHERE a.id = ANY(p_application_ids)
    AND a.archived_at IS NULL
    AND enrollment_private.can_review(a.institution_id);
$$;

CREATE OR REPLACE FUNCTION public.mark_enrollment_details_viewed(
  p_application_id uuid, p_application_version integer, p_profile_version integer
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  applicant public.enrollment_applications;
  profile_version integer;
BEGIN
  SELECT * INTO applicant FROM public.enrollment_applications WHERE id = p_application_id;
  IF NOT FOUND OR NOT enrollment_private.can_review(applicant.institution_id) OR applicant.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Application is unavailable for review.';
  END IF;
  SELECT version INTO profile_version FROM public.learner_profiles WHERE user_id = applicant.learner_user_id;
  IF applicant.version IS DISTINCT FROM p_application_version OR profile_version IS DISTINCT FROM p_profile_version THEN
    RAISE EXCEPTION 'Student details changed. Close and open the current application to review it again.';
  END IF;
  INSERT INTO enrollment_private.review_views
    (application_id, reviewer_id, application_version, profile_version)
  VALUES (applicant.id, auth.uid(), applicant.version, profile_version)
  ON CONFLICT (application_id, reviewer_id) DO UPDATE
    SET application_version = EXCLUDED.application_version,
        profile_version = EXCLUDED.profile_version,
        viewed_at = now();
END;
$$;

CREATE OR REPLACE FUNCTION enrollment_private.guard_enrollment_transition()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  previous_status text := CASE WHEN TG_OP = 'UPDATE' THEN OLD.application_status::text END;
  next_status text := NEW.application_status::text;
  current_score integer;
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
      (next_status = 'confirmed' AND previous_status IS DISTINCT FROM 'verified') THEN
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
    SELECT r.score INTO current_score FROM enrollment_private.readiness(NEW) r;
    IF current_score <> 100 THEN
      RAISE EXCEPTION 'Complete the form and approve the PSA birth certificate and valid ID before proceeding.';
    END IF;
    NEW.record_completeness := current_score;
  ELSIF next_status = 'submitted' THEN
    NEW.remarks := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION enrollment_private.require_enrollment_actions()
RETURNS trigger LANGUAGE plpgsql SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user IN ('authenticated', 'anon') AND OLD.application_status <> 'draft' THEN
      RAISE EXCEPTION 'Cancel the application to keep its enrollment history.';
    END IF;
    RETURN OLD;
  END IF;
  IF current_user IN ('authenticated', 'anon') AND
    ((TG_OP = 'INSERT' AND NEW.application_status::text NOT IN ('draft', 'submitted'))
      OR (TG_OP = 'UPDATE' AND (
        (NEW.application_status IS DISTINCT FROM OLD.application_status AND NEW.application_status::text NOT IN ('draft', 'submitted'))
        OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
        OR (OLD.application_status <> 'confirmed' AND NEW.archived_at IS DISTINCT FROM OLD.archived_at)
      ))) THEN
    RAISE EXCEPTION 'Use the enrollment review or cancellation action for this change.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_require_enrollment_actions ON public.enrollment_applications;
CREATE TRIGGER trg_require_enrollment_actions BEFORE INSERT OR UPDATE OR DELETE ON public.enrollment_applications
  FOR EACH ROW EXECUTE FUNCTION enrollment_private.require_enrollment_actions();
DROP TRIGGER IF EXISTS trg_defense_enrollment_transition ON public.enrollment_applications;
CREATE TRIGGER trg_defense_enrollment_transition BEFORE INSERT OR UPDATE ON public.enrollment_applications
  FOR EACH ROW EXECUTE FUNCTION enrollment_private.guard_enrollment_transition();

CREATE OR REPLACE FUNCTION public.review_enrollment_application(p_application_id uuid, p_action text, p_reason text DEFAULT NULL)
RETURNS public.enrollment_applications LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  applicant public.enrollment_applications;
BEGIN
  SELECT * INTO applicant FROM public.enrollment_applications WHERE id = p_application_id FOR UPDATE;
  IF NOT FOUND OR NOT enrollment_private.can_review(applicant.institution_id) OR applicant.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'Application is unavailable for review.';
  END IF;
  IF applicant.application_status <> 'submitted' THEN
    RAISE EXCEPTION 'Only a submitted application can be verified or unsubmitted.';
  END IF;
  CASE p_action
    WHEN 'verify' THEN
      UPDATE public.enrollment_applications SET application_status = 'verified', verified_at = now(), remarks = NULL
      WHERE id = applicant.id RETURNING * INTO applicant;
    WHEN 'return' THEN
      UPDATE public.enrollment_applications SET application_status = 'returned', remarks = btrim(p_reason)
      WHERE id = applicant.id RETURNING * INTO applicant;
    ELSE RAISE EXCEPTION 'Unknown review action.';
  END CASE;
  RETURN applicant;
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_own_enrollment(p_client_draft_id uuid, p_institution_id uuid, p_application_id uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  applicant public.enrollment_applications;
BEGIN
  IF NOT public.is_active_user() OR public.current_user_role() NOT IN ('applicant', 'scholar') THEN
    RAISE EXCEPTION 'Sign in with your learner account to cancel your application.';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(auth.uid()::text, 31));
  SELECT a.* INTO applicant FROM public.enrollment_applications a
  WHERE (p_application_id IS NOT NULL AND a.id = p_application_id) OR
    (p_application_id IS NULL AND a.client_draft_id = p_client_draft_id)
  FOR UPDATE;
  IF FOUND THEN
    IF applicant.learner_user_id <> auth.uid() THEN
      RAISE EXCEPTION 'Application does not belong to this learner.';
    END IF;
    IF p_client_draft_id IS NOT NULL AND applicant.client_draft_id IS NOT NULL
      AND applicant.client_draft_id <> p_client_draft_id THEN
      RAISE EXCEPTION 'The application and selected draft do not match.';
    END IF;
    IF applicant.application_status = 'archived' AND applicant.archive_reason = 'Cancelled by learner' THEN
      RETURN;
    END IF;
    IF applicant.archived_at IS NOT NULL OR applicant.application_status::text NOT IN ('draft', 'submitted', 'returned', 'verified') THEN
      RAISE EXCEPTION 'Only an application awaiting confirmation can be cancelled.';
    END IF;
    UPDATE public.enrollment_applications SET application_status = 'archived', archived_at = now(),
      archived_by_user_id = auth.uid(), archive_reason = 'Cancelled by learner', remarks = 'Cancelled by learner'
    WHERE id = applicant.id;
  ELSIF p_application_id IS NOT NULL THEN
    RAISE EXCEPTION 'Application was not found.';
  ELSE
    -- Reserve the draft ID even if its upload has not started, so a delayed offline retry cannot recreate it.
    INSERT INTO public.enrollment_applications
      (client_draft_id, reference_no, learner_user_id, institution_id, learner_name, application_status,
       archived_at, archived_by_user_id, archive_reason, remarks)
    SELECT p_client_draft_id, 'CANCEL-' || replace(p_client_draft_id::text, '-', ''), p.id, p_institution_id,
      p.full_name, 'archived', now(), p.id, 'Cancelled by learner', 'Cancelled by learner'
    FROM public.profiles p WHERE p.id = auth.uid();
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_enrollment_course(p_application_id uuid, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  applicant public.enrollment_applications;
BEGIN
  SELECT * INTO applicant FROM public.enrollment_applications WHERE id = p_application_id FOR UPDATE;
  IF NOT FOUND OR NOT enrollment_private.can_review(applicant.institution_id) OR applicant.application_status <> 'confirmed' THEN
    RAISE EXCEPTION 'A confirmed enrollment is required.';
  END IF;
  IF applicant.completed_at IS NOT NULL THEN RETURN; END IF;
  IF length(btrim(COALESCE(p_reason, ''))) < 5 THEN
    RAISE EXCEPTION 'Record how you confirmed this learner completed the course.';
  END IF;
  IF applicant.training_batch_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.training_batches b WHERE b.id = applicant.training_batch_id AND b.status = 'completed'
  ) THEN
    RAISE EXCEPTION 'Complete the training batch before marking this course complete.';
  END IF;
  UPDATE public.enrollment_applications SET completed_at = now(), archived_at = COALESCE(archived_at, now()),
    archived_by_user_id = auth.uid(), archive_reason = 'Course completed. ' || btrim(p_reason)
  WHERE id = applicant.id;
END;
$$;

CREATE OR REPLACE FUNCTION enrollment_private.log_enrollment_activity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  previous_status text := CASE WHEN TG_OP = 'UPDATE' THEN OLD.application_status::text END;
  event_status text := NEW.application_status::text;
  event_reason text;
  actor_id uuid := auth.uid();
BEGIN
  IF NEW.completed_at IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.completed_at IS NULL) THEN
    event_status := 'completed';
    event_reason := 'Course completed and archived.';
  ELSIF event_status IS NOT DISTINCT FROM previous_status THEN
    RETURN NEW;
  ELSIF event_status = 'archived' AND NEW.archive_reason = 'Cancelled by learner' THEN
    event_status := 'cancelled';
    event_reason := 'Application cancelled by the learner.';
  ELSE
    event_reason := CASE event_status
      WHEN 'submitted' THEN 'Registration submitted for review.'
      WHEN 'verified' THEN 'Requirements verified. Enrollment is awaiting confirmation.'
      WHEN 'confirmed' THEN 'Enrollment confirmed. Scholar ID: ' || NEW.scholar_id
      WHEN 'returned' THEN NEW.remarks
    END;
  END IF;
  IF event_reason IS NULL THEN RETURN NEW; END IF;
  actor_id := COALESCE(actor_id, NULLIF(current_setting('tesda.intake_actor_id', true), '')::uuid, NEW.learner_user_id);
  -- The existing confirmation RPC already records its status history, including batch placement.
  IF event_status <> 'confirmed' THEN
    INSERT INTO public.enrollment_status_histories
      (enrollment_application_id, reference_no, from_status, to_status, actor_user_id, reason)
    VALUES (NEW.id, NEW.reference_no, previous_status, event_status, actor_id, event_reason);
  END IF;
  INSERT INTO public.security_audit_logs (actor_user_id, institution_id, event, description, metadata)
  VALUES (actor_id, NEW.institution_id, 'enrollment_' || event_status,
    'Enrollment ' || NEW.reference_no || ': ' || CASE WHEN event_status = 'completed' THEN NEW.archive_reason ELSE event_reason END,
    jsonb_build_object('application_id', NEW.id, 'reference_no', NEW.reference_no));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_defense_enrollment_activity ON public.enrollment_applications;
CREATE TRIGGER trg_defense_enrollment_activity AFTER INSERT OR UPDATE ON public.enrollment_applications
  FOR EACH ROW EXECUTE FUNCTION enrollment_private.log_enrollment_activity();

CREATE OR REPLACE FUNCTION enrollment_private.identity_text(p_value text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = ''
AS $$
  SELECT lower(btrim(regexp_replace(COALESCE(p_value, ''), '[[:space:]]+', ' ', 'g')));
$$;

CREATE INDEX IF NOT EXISTS idx_learner_identity_lookup ON public.learner_profiles (
  birthdate, enrollment_private.identity_text(first_name), enrollment_private.identity_text(last_name)
);

CREATE OR REPLACE FUNCTION enrollment_private.guard_duplicate_learner()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  first_name_key text := enrollment_private.identity_text(NEW.first_name);
  last_name_key text := enrollment_private.identity_text(NEW.last_name);
  sex_key text := enrollment_private.identity_text(NEW.sex);
BEGIN
  IF NEW.birthdate IS NULL OR sex_key = '' OR first_name_key = '' OR last_name_key = '' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.first_name, NEW.last_name, NEW.middle_name, NEW.extension_name, NEW.birthdate, NEW.sex)
    IS NOT DISTINCT FROM (OLD.first_name, OLD.last_name, OLD.middle_name, OLD.extension_name, OLD.birthdate, OLD.sex) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND EXISTS (
    SELECT 1 FROM public.learner_profiles existing
    WHERE existing.user_id = NEW.user_id
      AND (existing.first_name, existing.last_name, existing.middle_name, existing.extension_name, existing.birthdate, existing.sex)
      IS NOT DISTINCT FROM (NEW.first_name, NEW.last_name, NEW.middle_name, NEW.extension_name, NEW.birthdate, NEW.sex)
  ) THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(first_name_key || '|' || last_name_key || '|' || NEW.birthdate || '|' || sex_key, 32));
  IF EXISTS (
    SELECT 1 FROM public.learner_profiles p
    WHERE p.user_id <> NEW.user_id AND p.birthdate = NEW.birthdate
      AND enrollment_private.identity_text(p.first_name) = first_name_key
      AND enrollment_private.identity_text(p.last_name) = last_name_key
      AND enrollment_private.identity_text(p.middle_name) = enrollment_private.identity_text(NEW.middle_name)
      AND enrollment_private.identity_text(p.extension_name) = enrollment_private.identity_text(NEW.extension_name)
      AND enrollment_private.identity_text(p.sex) = sex_key
  ) THEN
    RAISE EXCEPTION 'An existing learner has the same full name, birthdate and sex. Use the existing account or ask the Registrar for help.'
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_defense_duplicate_learner ON public.learner_profiles;
CREATE TRIGGER trg_defense_duplicate_learner
  BEFORE INSERT OR UPDATE OF first_name, last_name, middle_name, extension_name, birthdate, sex
  ON public.learner_profiles FOR EACH ROW EXECUTE FUNCTION enrollment_private.guard_duplicate_learner();

-- The staff duplicate-review screen lists only matches within the reviewer's campus.
CREATE OR REPLACE FUNCTION public.detect_duplicate_learner_candidates(
  p_institution_id uuid, p_first_name text, p_last_name text, p_birthdate date DEFAULT NULL,
  p_email text DEFAULT NULL, p_uli_number text DEFAULT NULL, p_exclude_user_id uuid DEFAULT NULL
)
RETURNS TABLE (profile_id uuid, user_id uuid, full_name text, uli_number varchar, birthdate date, match_reason text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT lp.id, lp.user_id, concat_ws(' ', lp.first_name, lp.middle_name, lp.last_name, lp.extension_name),
    lp.uli_number, lp.birthdate,
    CASE
      WHEN lp.uli_number = p_uli_number THEN 'Exact ULI number match'
      WHEN lower(btrim(pr.email)) = lower(btrim(p_email)) THEN 'Matching email address'
      WHEN lp.birthdate = p_birthdate THEN 'Matching name and birthdate'
      ELSE 'Similar name; review identity'
    END
  FROM public.learner_profiles lp
  JOIN public.profiles pr ON pr.id = lp.user_id
  WHERE enrollment_private.can_review(p_institution_id)
    AND lp.institution_id = p_institution_id
    AND lp.user_id IS DISTINCT FROM p_exclude_user_id
    AND (lp.uli_number = p_uli_number OR lower(btrim(pr.email)) = lower(btrim(p_email))
      OR (enrollment_private.identity_text(lp.first_name) = enrollment_private.identity_text(p_first_name)
        AND enrollment_private.identity_text(lp.last_name) = enrollment_private.identity_text(p_last_name)))
  LIMIT 20;
$$;

REVOKE ALL ON FUNCTION public.detect_duplicate_learner_candidates(uuid, text, text, date, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.detect_duplicate_learner_candidates(uuid, text, text, date, text, text, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION enrollment_private.guard_new_course_application()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF NEW.archived_at IS NOT NULL OR NEW.application_status <> 'submitted' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.application_status = OLD.application_status AND NEW.course_id IS NOT DISTINCT FROM OLD.course_id THEN
    RETURN NEW;
  END IF;
  IF NEW.course_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.courses c WHERE c.id = NEW.course_id AND c.institution_id = NEW.institution_id
  ) THEN
    RAISE EXCEPTION 'Select a training course offered by this campus.';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.learner_user_id::text, 31));
  IF EXISTS (
    SELECT 1 FROM public.enrollment_applications a
    WHERE a.learner_user_id = NEW.learner_user_id AND a.id <> NEW.id
      AND ((a.archived_at IS NULL AND a.application_status::text IN ('draft', 'submitted', 'returned', 'verified'))
        OR (a.application_status = 'confirmed' AND a.completed_at IS NULL))
  ) THEN
    RAISE EXCEPTION 'An enrollment is already open on this account. Continue that application or complete the active course first.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.enrollment_applications a
    WHERE a.learner_user_id = NEW.learner_user_id AND a.id <> NEW.id AND a.course_id = NEW.course_id
      AND (a.completed_at IS NOT NULL OR (a.application_status = 'confirmed' AND a.archived_at IS NULL))
  ) THEN
    RAISE EXCEPTION 'This course was already taken. Select a different course.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_defense_new_course ON public.enrollment_applications;
CREATE TRIGGER trg_defense_new_course BEFORE INSERT OR UPDATE OF application_status, course_id ON public.enrollment_applications
  FOR EACH ROW EXECUTE FUNCTION enrollment_private.guard_new_course_application();

REVOKE ALL ON FUNCTION public.get_enrollment_readiness(uuid[]),
  public.mark_enrollment_details_viewed(uuid, integer, integer),
  public.review_enrollment_application(uuid, text, text),
  public.cancel_own_enrollment(uuid, uuid, uuid), public.complete_enrollment_course(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_enrollment_readiness(uuid[]),
  public.mark_enrollment_details_viewed(uuid, integer, integer),
  public.review_enrollment_application(uuid, text, text),
  public.cancel_own_enrollment(uuid, uuid, uuid), public.complete_enrollment_course(uuid, text) TO authenticated;

-- One transaction covers the offline profile and application writes.
CREATE OR REPLACE FUNCTION public.save_enrollment_registration(p_actor_id uuid, p_profile jsonb, p_application jsonb)
RETURNS public.enrollment_applications LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  learner public.learner_profiles := jsonb_populate_record(NULL::public.learner_profiles, p_profile);
  incoming public.enrollment_applications := jsonb_populate_record(NULL::public.enrollment_applications, p_application);
  applicant public.enrollment_applications;
  actor_role text;
BEGIN
  SELECT role::text INTO actor_role FROM public.profiles WHERE id = p_actor_id AND account_status = 'active';
  IF actor_role IS NULL OR learner.user_id IS DISTINCT FROM incoming.learner_user_id
    OR learner.institution_id IS DISTINCT FROM incoming.institution_id
    OR incoming.client_draft_id IS NULL OR incoming.application_status::text NOT IN ('draft', 'submitted') THEN
    RAISE EXCEPTION 'Invalid enrollment registration.';
  END IF;
  IF p_actor_id <> learner.user_id THEN
    IF actor_role NOT IN ('system_administrator', 'institutional_administrator', 'registrar')
      OR (actor_role <> 'system_administrator' AND NOT EXISTS (
        SELECT 1 FROM public.institution_user m WHERE m.user_id = p_actor_id AND m.institution_id = learner.institution_id
      )) OR NOT EXISTS (
        SELECT 1 FROM public.learner_profiles p WHERE p.user_id = learner.user_id AND p.institution_id = learner.institution_id
      ) THEN
      RAISE EXCEPTION 'Learner is unavailable in this campus.';
    END IF;
  ELSIF actor_role NOT IN ('applicant', 'scholar') THEN
    RAISE EXCEPTION 'Select a learner account before submitting registration.';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(learner.user_id::text, 31));
  SELECT * INTO applicant FROM public.enrollment_applications a
  WHERE a.client_draft_id = incoming.client_draft_id FOR UPDATE;
  IF FOUND THEN
    IF applicant.learner_user_id <> learner.user_id OR applicant.institution_id <> incoming.institution_id THEN
      RAISE EXCEPTION 'Registration belongs to another learner or institution.';
    END IF;
    IF applicant.archived_at IS NOT NULL THEN
      RAISE EXCEPTION 'This registration is closed. Start a new application for a different course.';
    END IF;
    IF applicant.application_status IN ('verified', 'confirmed') THEN
      IF incoming.course_id IS DISTINCT FROM applicant.course_id THEN
        RAISE EXCEPTION 'A verified enrollment cannot change courses.';
      END IF;
      incoming.application_status := applicant.application_status;
      incoming.record_completeness := applicant.record_completeness;
    ELSIF applicant.application_status = 'submitted' THEN
      incoming.application_status := applicant.application_status;
    END IF;
  END IF;

  PERFORM set_config('tesda.intake_actor_id', p_actor_id::text, true);
  INSERT INTO public.learner_profiles (
      user_id, institution_id, entry_date, id_picture_url, last_name,
      first_name, middle_name, extension_name, address_line, barangay,
      district, city_municipality, province, region, email_or_facebook,
      contact_number, nationality, sex, civil_status, employment_status,
      employment_type, birthdate, birthplace_city, birthplace_province, birthplace_region,
      educational_attainment, guardian_name, guardian_address, classifications, classification_other,
      disability_types, disability_other, disability_cause, course_id, scholarship_package,
      privacy_consent, applicant_signature_name, date_accomplished, noted_by_name, date_received,
      submitted_at
  ) VALUES (
      learner.user_id, learner.institution_id, learner.entry_date, learner.id_picture_url,
      learner.last_name, learner.first_name, learner.middle_name, learner.extension_name,
      learner.address_line, learner.barangay, learner.district, learner.city_municipality,
      learner.province, learner.region, learner.email_or_facebook, learner.contact_number,
      learner.nationality, learner.sex, learner.civil_status, learner.employment_status,
      learner.employment_type, learner.birthdate, learner.birthplace_city, learner.birthplace_province,
      learner.birthplace_region, learner.educational_attainment, learner.guardian_name, learner.guardian_address,
      learner.classifications, learner.classification_other, learner.disability_types, learner.disability_other,
      learner.disability_cause, learner.course_id, learner.scholarship_package, learner.privacy_consent,
      learner.applicant_signature_name, learner.date_accomplished, learner.noted_by_name, learner.date_received,
      learner.submitted_at
  )
  ON CONFLICT (user_id) DO UPDATE SET
      institution_id = EXCLUDED.institution_id,
      entry_date = EXCLUDED.entry_date,
      id_picture_url = EXCLUDED.id_picture_url,
      last_name = EXCLUDED.last_name,
      first_name = EXCLUDED.first_name,
      middle_name = EXCLUDED.middle_name,
      extension_name = EXCLUDED.extension_name,
      address_line = EXCLUDED.address_line,
      barangay = EXCLUDED.barangay,
      district = EXCLUDED.district,
      city_municipality = EXCLUDED.city_municipality,
      province = EXCLUDED.province,
      region = EXCLUDED.region,
      email_or_facebook = EXCLUDED.email_or_facebook,
      contact_number = EXCLUDED.contact_number,
      nationality = EXCLUDED.nationality,
      sex = EXCLUDED.sex,
      civil_status = EXCLUDED.civil_status,
      employment_status = EXCLUDED.employment_status,
      employment_type = EXCLUDED.employment_type,
      birthdate = EXCLUDED.birthdate,
      birthplace_city = EXCLUDED.birthplace_city,
      birthplace_province = EXCLUDED.birthplace_province,
      birthplace_region = EXCLUDED.birthplace_region,
      educational_attainment = EXCLUDED.educational_attainment,
      guardian_name = EXCLUDED.guardian_name,
      guardian_address = EXCLUDED.guardian_address,
      classifications = EXCLUDED.classifications,
      classification_other = EXCLUDED.classification_other,
      disability_types = EXCLUDED.disability_types,
      disability_other = EXCLUDED.disability_other,
      disability_cause = EXCLUDED.disability_cause,
      course_id = EXCLUDED.course_id,
      scholarship_package = EXCLUDED.scholarship_package,
      privacy_consent = EXCLUDED.privacy_consent,
      applicant_signature_name = EXCLUDED.applicant_signature_name,
      date_accomplished = EXCLUDED.date_accomplished,
      noted_by_name = EXCLUDED.noted_by_name,
      date_received = EXCLUDED.date_received,
      submitted_at = EXCLUDED.submitted_at;

  IF applicant.id IS NULL THEN
    INSERT INTO public.enrollment_applications (
      client_draft_id, reference_no, learner_user_id, institution_id, course_id, learner_name, email,
      contact_number, application_status, record_completeness, submitted_at
    ) VALUES (
      incoming.client_draft_id, incoming.reference_no, incoming.learner_user_id, incoming.institution_id,
      incoming.course_id, incoming.learner_name, incoming.email, incoming.contact_number,
      incoming.application_status, incoming.record_completeness, incoming.submitted_at
    ) RETURNING * INTO applicant;
  ELSE
    IF incoming.application_status = 'submitted' AND applicant.application_status <> 'submitted'
      AND applicant.application_status <> 'returned' THEN
      applicant.submitted_at := incoming.submitted_at;
    END IF;
    UPDATE public.enrollment_applications
    SET course_id = incoming.course_id, learner_name = incoming.learner_name, email = incoming.email,
      contact_number = incoming.contact_number, application_status = incoming.application_status,
      record_completeness = incoming.record_completeness, submitted_at = COALESCE(applicant.submitted_at, incoming.submitted_at)
    WHERE id = applicant.id RETURNING * INTO applicant;
  END IF;
  PERFORM set_config('tesda.intake_actor_id', '', true);
  RETURN applicant;
END;
$$;

REVOKE ALL ON FUNCTION public.save_enrollment_registration(uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_enrollment_registration(uuid, jsonb, jsonb) TO service_role;

-- Keep a permanent per-campus counter, including when a batch is deleted.
CREATE TABLE IF NOT EXISTS enrollment_private.batch_sequences (
  institution_id uuid PRIMARY KEY REFERENCES public.institutions(id) ON DELETE CASCADE,
  last_number bigint NOT NULL
);
ALTER TABLE enrollment_private.batch_sequences ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION enrollment_private.last_batch_number(p_institution_id uuid, p_code text)
RETURNS bigint LANGUAGE sql STABLE SET search_path = ''
AS $$
  SELECT GREATEST(
    (SELECT last_number FROM enrollment_private.batch_sequences WHERE institution_id = p_institution_id),
      (SELECT max(substring(b.code FROM '[0-9]+$')::bigint)
         FROM public.training_batches b
         WHERE b.institution_id = p_institution_id
           AND starts_with(upper(b.code), upper(p_code) || '-')
           AND substring(b.code FROM length(p_code) + 2) ~ '^[0-9]{1,15}$'),
    0);
$$;

INSERT INTO enrollment_private.batch_sequences (institution_id, last_number)
SELECT i.id, enrollment_private.last_batch_number(i.id, i.code)
FROM public.institutions i
ON CONFLICT (institution_id) DO UPDATE
  SET last_number = GREATEST(batch_sequences.last_number, EXCLUDED.last_number);

CREATE OR REPLACE FUNCTION public.get_next_batch_code(p_institution_id uuid)
RETURNS TABLE (last_code text, next_code text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT COALESCE(
    CASE WHEN n.number > 0 THEN upper(i.code) || '-' || lpad(n.number::text, greatest(3, length(n.number::text)), '0') END,
    (SELECT b.code FROM public.training_batches b WHERE b.institution_id = i.id ORDER BY b.created_at DESC LIMIT 1)),
    upper(i.code) || '-' || lpad((n.number + 1)::text, greatest(3, length((n.number + 1)::text)), '0')
  FROM public.institutions i
  CROSS JOIN LATERAL (SELECT enrollment_private.last_batch_number(i.id, i.code) AS number) n
  WHERE i.id = p_institution_id AND enrollment_private.can_review(i.id);
$$;

REVOKE ALL ON FUNCTION public.get_next_batch_code(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_next_batch_code(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.apply_batch_rules()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  campus_code text;
  next_number bigint;
BEGIN
  IF NEW.school_year IS NULL THEN RETURN NEW; END IF;
  IF NEW.school_year !~ '^[0-9]{4}(-[0-9]{4})?$' THEN
    RAISE EXCEPTION 'Enter the school year like 2026 or 2026-2027.' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.courses c WHERE c.id = NEW.course_id AND c.institution_id = NEW.institution_id) THEN
    RAISE EXCEPTION 'That course does not belong to this campus.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.capacity > 25 THEN
    RAISE EXCEPTION 'A batch can take at most 25 scholars.' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.code IS DISTINCT FROM OLD.code OR NEW.institution_id IS DISTINCT FROM OLD.institution_id
      OR NEW.course_id IS DISTINCT FROM OLD.course_id OR NEW.school_year IS DISTINCT FROM OLD.school_year
      OR NEW.batch_number IS DISTINCT FROM OLD.batch_number THEN
      RAISE EXCEPTION 'The assigned batch code, course and school year cannot be changed.';
    END IF;
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.course_id::text, 0));
  SELECT candidate INTO NEW.batch_number
  FROM generate_series(1, 6) candidate
  WHERE NOT EXISTS (SELECT 1 FROM public.training_batches b
    WHERE b.course_id = NEW.course_id AND b.school_year = NEW.school_year
      AND b.batch_number = candidate AND b.archived_at IS NULL)
  ORDER BY candidate LIMIT 1;
  IF NEW.batch_number IS NULL THEN
    RAISE EXCEPTION 'All six batches already exist for this course and school year.' USING ERRCODE = 'check_violation';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.institution_id::text, 33));
  SELECT upper(i.code) INTO campus_code FROM public.institutions i WHERE i.id = NEW.institution_id;
  next_number := enrollment_private.last_batch_number(NEW.institution_id, campus_code) + 1;
  INSERT INTO enrollment_private.batch_sequences (institution_id, last_number)
  VALUES (NEW.institution_id, next_number)
  ON CONFLICT (institution_id) DO UPDATE SET last_number = EXCLUDED.last_number;

  NEW.code := campus_code || '-' || lpad(next_number::text, greatest(3, length(next_number::text)), '0');
  NEW.name := 'Batch ' || NEW.batch_number;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_apply_batch_rules ON public.training_batches;
CREATE TRIGGER trg_apply_batch_rules BEFORE INSERT OR UPDATE OF school_year, batch_number, course_id, capacity, code, institution_id
  ON public.training_batches FOR EACH ROW EXECUTE FUNCTION public.apply_batch_rules();

CREATE OR REPLACE FUNCTION public.get_archived_learner_accounts(p_user_ids uuid[])
RETURNS TABLE (user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT DISTINCT completed.learner_user_id
  FROM public.enrollment_applications completed
  WHERE completed.learner_user_id = ANY(p_user_ids)
    AND completed.completed_at IS NOT NULL
    AND enrollment_private.can_review(completed.institution_id)
    AND NOT EXISTS (
      SELECT 1 FROM public.enrollment_applications current_application
      WHERE current_application.learner_user_id = completed.learner_user_id
        AND current_application.archived_at IS NULL
        AND current_application.application_status::text IN ('draft', 'submitted', 'returned', 'verified', 'confirmed')
    );
$$;

REVOKE ALL ON FUNCTION public.get_archived_learner_accounts(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_archived_learner_accounts(uuid[]) TO authenticated;

NOTIFY pgrst, 'reload schema';
