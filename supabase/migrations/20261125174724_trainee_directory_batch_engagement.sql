-- Use one active application per learner and course while retaining course history.
ALTER TABLE public.enrollment_applications
  ADD COLUMN IF NOT EXISTS registration_snapshot jsonb;

CREATE INDEX IF NOT EXISTS idx_enrollments_learner_course
  ON public.enrollment_applications (learner_user_id, course_id);

CREATE TABLE IF NOT EXISTS enrollment_private.enrollment_draft_links (
  draft_id uuid PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES public.enrollment_applications(id) ON DELETE CASCADE
);
ALTER TABLE enrollment_private.enrollment_draft_links ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA enrollment_private TO service_role;
GRANT SELECT, INSERT ON enrollment_private.enrollment_draft_links TO service_role;

CREATE OR REPLACE FUNCTION enrollment_private.freeze_course_registration()
RETURNS trigger LANGUAGE plpgsql SET search_path = ''
AS $$
BEGIN
  IF OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL AND NEW.application_status = 'confirmed' THEN
    SELECT (to_jsonb(p) - ARRAY['id','legacy_id','uli_number','uli_assigned_at','uli_assigned_by_user_id','version','created_at','updated_at'])
    INTO NEW.registration_snapshot FROM public.learner_profiles p
    WHERE p.user_id = NEW.learner_user_id AND p.institution_id = NEW.institution_id;
    NEW.registration_snapshot := COALESCE(NEW.registration_snapshot, OLD.registration_snapshot);
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_freeze_course_registration ON public.enrollment_applications;
CREATE TRIGGER trg_freeze_course_registration BEFORE UPDATE OF archived_at ON public.enrollment_applications
  FOR EACH ROW EXECUTE FUNCTION enrollment_private.freeze_course_registration();

CREATE OR REPLACE FUNCTION public.save_enrollment_registration(p_actor_id uuid, p_profile jsonb, p_application jsonb)
RETURNS public.enrollment_applications LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  learner public.learner_profiles := jsonb_populate_record(NULL::public.learner_profiles, p_profile);
  incoming public.enrollment_applications := jsonb_populate_record(NULL::public.enrollment_applications, p_application);
  applicant public.enrollment_applications;
  actor_role text;
  linked_application_id uuid;
  form_snapshot jsonb;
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
  SELECT l.application_id INTO linked_application_id FROM enrollment_private.enrollment_draft_links l
  WHERE l.draft_id = incoming.client_draft_id;
  SELECT * INTO applicant FROM public.enrollment_applications a
  WHERE a.client_draft_id = incoming.client_draft_id OR a.id = linked_application_id
  ORDER BY (a.id = linked_application_id) DESC NULLS LAST LIMIT 1 FOR UPDATE;
  IF applicant.id IS NULL AND incoming.course_id IS NOT NULL THEN
    SELECT * INTO applicant FROM public.enrollment_applications a
    WHERE a.learner_user_id = learner.user_id AND a.institution_id = incoming.institution_id AND a.course_id = incoming.course_id
      AND (a.archived_at IS NULL OR a.completed_at IS NOT NULL)
      AND a.application_status::text IN ('draft', 'returned', 'submitted', 'verified', 'confirmed')
    ORDER BY (a.archived_at IS NULL) DESC, (a.application_status = 'confirmed') DESC, a.created_at DESC, a.id
    LIMIT 1 FOR UPDATE;
  END IF;
  IF applicant.id IS NOT NULL THEN
    IF applicant.learner_user_id <> learner.user_id OR applicant.institution_id <> incoming.institution_id THEN
      RAISE EXCEPTION 'Registration belongs to another learner or institution.';
    END IF;
    IF applicant.archived_at IS NOT NULL AND applicant.completed_at IS NULL THEN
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

  form_snapshot := to_jsonb(learner) - ARRAY['id','legacy_id','uli_number','uli_assigned_at','uli_assigned_by_user_id','version','created_at','updated_at'];
  PERFORM set_config('tesda.intake_actor_id', p_actor_id::text, true);
  -- Editing a completed course updates its own form while the current learner profile remains available to a later course.
  IF applicant.completed_at IS NULL THEN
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
  END IF;

  IF applicant.id IS NULL THEN
    INSERT INTO public.enrollment_applications (
      client_draft_id, reference_no, learner_user_id, institution_id, course_id, learner_name, email,
      contact_number, application_status, record_completeness, submitted_at, registration_snapshot
    ) VALUES (
      incoming.client_draft_id, incoming.reference_no, incoming.learner_user_id, incoming.institution_id,
      incoming.course_id, incoming.learner_name, incoming.email, incoming.contact_number,
      incoming.application_status, incoming.record_completeness, incoming.submitted_at, form_snapshot
    ) RETURNING * INTO applicant;
  ELSE
    IF incoming.application_status = 'submitted' AND applicant.application_status <> 'submitted'
      AND applicant.application_status <> 'returned' THEN
      applicant.submitted_at := incoming.submitted_at;
    END IF;
    UPDATE public.enrollment_applications
    SET course_id = incoming.course_id, learner_name = incoming.learner_name, email = incoming.email,
      contact_number = incoming.contact_number, application_status = incoming.application_status,
      record_completeness = incoming.record_completeness, registration_snapshot = form_snapshot,
      submitted_at = COALESCE(applicant.submitted_at, incoming.submitted_at)
    WHERE id = applicant.id RETURNING * INTO applicant;
  END IF;
  IF incoming.client_draft_id IS DISTINCT FROM applicant.client_draft_id THEN
    INSERT INTO enrollment_private.enrollment_draft_links (draft_id, application_id)
    VALUES (incoming.client_draft_id, applicant.id)
    ON CONFLICT (draft_id) DO NOTHING;
    IF NOT EXISTS (SELECT 1 FROM enrollment_private.enrollment_draft_links l
      WHERE l.draft_id = incoming.client_draft_id AND l.application_id = applicant.id) THEN
      RAISE EXCEPTION 'This saved draft belongs to another application.';
    END IF;
  END IF;
  PERFORM set_config('tesda.intake_actor_id', '', true);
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
    (p_application_id IS NULL AND (a.client_draft_id = p_client_draft_id OR EXISTS (
      SELECT 1 FROM enrollment_private.enrollment_draft_links l WHERE l.draft_id = p_client_draft_id AND l.application_id = a.id)))
  FOR UPDATE;
  IF FOUND THEN
    IF applicant.learner_user_id <> auth.uid() THEN
      RAISE EXCEPTION 'Application does not belong to this learner.';
    END IF;
    IF p_client_draft_id IS NOT NULL AND applicant.client_draft_id IS NOT NULL
      AND applicant.client_draft_id <> p_client_draft_id
      AND NOT EXISTS (SELECT 1 FROM enrollment_private.enrollment_draft_links l
        WHERE l.draft_id = p_client_draft_id AND l.application_id = applicant.id) THEN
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

CREATE OR REPLACE FUNCTION enrollment_private.readiness(p_application public.enrollment_applications)
RETURNS TABLE (score integer, requirements jsonb)
LANGUAGE sql STABLE SET search_path = ''
AS $$
  WITH profile AS (
    SELECT CASE WHEN p_application.archived_at IS NOT NULL AND p_application.registration_snapshot IS NOT NULL
      THEN p_application.registration_snapshot ELSE (
        SELECT to_jsonb(p) FROM public.learner_profiles p
        WHERE p.user_id = p_application.learner_user_id
      ) END AS fields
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
    SELECT required.position, required.key, required.weight,
      CASE
        WHEN latest.status IN ('approved', 'verified') THEN 'Complete'
        WHEN latest.status = 'pending' THEN 'Needs approval'
        WHEN latest.status = 'rejected' THEN 'Needs replacement'
        ELSE 'Missing'
      END AS status
    FROM (VALUES
      (2, 'psa_birth_certificate', 'birth_certificate', 30),
      (3, 'government_id', 'valid_id', 30),
      (4, 'educational_records', 'form_137', 7),
      (5, 'id_pictures', 'id_photo', 7),
      (6, 'medical_certificate', 'medical_certificate', 6)
    ) required(position, key, legacy_key, weight)
    LEFT JOIN LATERAL (
      SELECT d.status::text FROM public.learner_documents d
      WHERE d.user_id = p_application.learner_user_id AND d.document_type IN (required.key, required.legacy_key)
      ORDER BY d.created_at DESC, d.id DESC LIMIT 1
    ) latest ON true
  ), checklist AS (
    SELECT 1 AS position, 'registration_form' AS key,
      CASE WHEN cardinality(form.missing) = 0 THEN 'Complete' ELSE 'Incomplete' END AS status,
      form.missing, 20 AS weight
    FROM form
    UNION ALL
    SELECT position, key, status, ARRAY[]::text[], weight FROM documents
  )
  SELECT COALESCE(sum(weight) FILTER (WHERE status = 'Complete'), 0)::integer,
    jsonb_agg(jsonb_build_object('key', key, 'status', status, 'missing_fields', missing) ORDER BY position)
  FROM checklist;
$$;

-- Use the same requirements for both the review guard and the batch report.
DO $$
DECLARE
  definition text;
BEGIN
  SELECT pg_get_functiondef('enrollment_private.guard_enrollment_transition()'::regprocedure) INTO definition;
  IF position('Complete the form and approve the PSA birth certificate and valid ID before proceeding.' IN definition) > 0 THEN
    EXECUTE replace(definition, 'Complete the form and approve the PSA birth certificate and valid ID before proceeding.',
      'Complete the registration form and verify all required documents before proceeding.');
  END IF;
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
      WHEN 'verified' THEN 'Requirements completed. Enrollment is awaiting confirmation.'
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

-- Align the metadata limit with the 10 MiB learner-documents bucket and client.
DO $$
DECLARE
  old_constraint record;
BEGIN
  FOR old_constraint IN SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.learner_documents'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%size_bytes%'
      AND pg_get_constraintdef(oid) LIKE '%5242880%'
  LOOP
    EXECUTE format('ALTER TABLE public.learner_documents DROP CONSTRAINT %I', old_constraint.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.learner_documents'::regclass
    AND pg_get_constraintdef(oid) LIKE '%size_bytes%' AND pg_get_constraintdef(oid) LIKE '%10485760%') THEN
    ALTER TABLE public.learner_documents ADD CONSTRAINT learner_documents_upload_size
      CHECK (size_bytes > 0 AND size_bytes <= 10485760);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_batch_completeness(p_batch_id uuid)
RETURNS TABLE (reference_no text, scholar_id text, learner_name text, course_name text, score integer, requirements jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT a.reference_no::text, a.scholar_id::text, a.learner_name::text, c.name::text, r.score, r.requirements
  FROM public.training_batches b
  JOIN public.enrollment_applications a ON a.training_batch_id = b.id AND a.institution_id = b.institution_id
  JOIN public.courses c ON c.id = b.course_id
  CROSS JOIN LATERAL enrollment_private.readiness(a) r
  WHERE b.id = p_batch_id
    AND (enrollment_private.can_review(b.institution_id) OR
      (public.current_user_role() = 'focal_person' AND public.has_institution_access(b.institution_id)))
    AND a.application_status = 'confirmed'
    AND (a.archived_at IS NULL OR a.completed_at IS NOT NULL)
  ORDER BY a.learner_name, a.reference_no;
$$;

REVOKE ALL ON FUNCTION public.get_batch_completeness(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_batch_completeness(uuid) TO authenticated;

-- Batch bulletins share the existing publication flow and narrow the audience to the assigned roster.
ALTER TABLE public.announcements ADD COLUMN IF NOT EXISTS training_batch_id uuid
  REFERENCES public.training_batches(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_announcements_training_batch ON public.announcements (training_batch_id)
  WHERE training_batch_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enrollment_private.guard_batch_announcement()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  campus uuid;
  actor uuid := COALESCE(auth.uid(), NEW.author_user_id);
  actor_role text;
BEGIN
  IF NEW.training_batch_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.training_batch_id IS NOT DISTINCT FROM OLD.training_batch_id
    AND NEW.institution_id IS NOT DISTINCT FROM OLD.institution_id AND NEW.target_roles IS NOT DISTINCT FROM OLD.target_roles THEN
    RETURN NEW;
  END IF;
  SELECT b.institution_id INTO campus FROM public.training_batches b
  WHERE b.id = NEW.training_batch_id AND b.archived_at IS NULL;
  SELECT p.role::text INTO actor_role FROM public.profiles p WHERE p.id = actor AND p.account_status = 'active';
  IF campus IS NULL OR actor_role IS NULL OR actor_role NOT IN ('system_administrator', 'institutional_administrator', 'registrar')
    OR (actor_role <> 'system_administrator' AND NOT EXISTS (
      SELECT 1 FROM public.institution_user m WHERE m.user_id = actor AND m.institution_id = campus
    )) THEN
    RAISE EXCEPTION 'This training batch is unavailable to the announcement publisher.';
  END IF;
  IF NEW.institution_id IS NOT NULL AND NEW.institution_id <> campus THEN
    RAISE EXCEPTION 'The batch and announcement must belong to the same campus.';
  END IF;
  NEW.institution_id := campus;
  NEW.target_roles := ARRAY['scholar']::text[];
  NEW.audience := 'scholar';
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_batch_announcement ON public.announcements;
CREATE TRIGGER trg_batch_announcement BEFORE INSERT OR UPDATE OF training_batch_id, institution_id, target_roles
  ON public.announcements FOR EACH ROW EXECUTE FUNCTION enrollment_private.guard_batch_announcement();

DROP POLICY IF EXISTS "Batch announcements require roster access" ON public.announcements;
CREATE POLICY "Batch announcements require roster access" ON public.announcements AS RESTRICTIVE
FOR SELECT TO authenticated USING (
  training_batch_id IS NULL OR public.is_system_admin()
  OR (public.current_user_role() IN ('institutional_administrator', 'registrar') AND public.has_institution_access(institution_id))
  OR EXISTS (
    SELECT 1 FROM public.enrollment_applications a
    WHERE a.learner_user_id = auth.uid() AND a.training_batch_id = announcements.training_batch_id
      AND a.application_status = 'confirmed' AND (a.archived_at IS NULL OR a.completed_at IS NOT NULL)
  )
);

DROP POLICY IF EXISTS "Authenticated active users read scoped announcement-attachments objects" ON storage.objects;
DROP POLICY IF EXISTS "Read attachments for visible announcements" ON storage.objects;
DROP POLICY IF EXISTS "Read attachments for visible announcements" ON storage.objects;
CREATE POLICY "Read attachments for visible announcements" ON storage.objects FOR SELECT TO authenticated
USING (
  bucket_id = 'announcement-attachments' AND public.is_active_user()
  AND EXISTS (SELECT 1 FROM public.announcements a WHERE a.attachment_path = storage.objects.name)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
    AND NOT EXISTS (SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'announcements') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.announcements;
  END IF;
END;
$$;

-- Record domain writes as server-issued events in the existing append-only trail.
CREATE OR REPLACE FUNCTION enrollment_private.record_system_activity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  before_row jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  after_row jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  entry jsonb := COALESCE(after_row, before_row);
  ignored_fields text[] := ARRAY['version','created_at','updated_at','last_login_at'];
  changed_fields jsonb;
  actor uuid;
  campus uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT jsonb_agg(key ORDER BY key) INTO changed_fields
    FROM jsonb_object_keys(after_row - ignored_fields) AS fields(key)
    WHERE (after_row->key) IS DISTINCT FROM (before_row->key);
    IF changed_fields IS NULL THEN RETURN NEW; END IF;
  END IF;

  actor := COALESCE(auth.uid(), NULLIF(current_setting('tesda.intake_actor_id', true), '')::uuid,
    (entry->>'author_user_id')::uuid, (entry->>'reviewed_by_user_id')::uuid,
    (entry->>'uploaded_by_user_id')::uuid, (entry->>'user_id')::uuid);
  campus := (entry->>'institution_id')::uuid;
  IF campus IS NULL AND entry->>'course_id' IS NOT NULL THEN
    SELECT c.institution_id INTO campus FROM public.courses c WHERE c.id = (entry->>'course_id')::uuid;
  END IF;
  IF campus IS NULL AND entry->>'course_id' IS NOT NULL THEN
    SELECT c.institution_id INTO campus FROM public.courses c WHERE c.id = (entry->>'course_id')::uuid;
  END IF;
  IF campus IS NULL AND TG_TABLE_NAME = 'learner_documents' THEN
    SELECT p.institution_id INTO campus FROM public.learner_profiles p WHERE p.user_id = (entry->>'user_id')::uuid;
  END IF;
  IF campus IS NULL AND entry->>'enrollment_application_id' IS NOT NULL THEN
    SELECT a.institution_id INTO campus FROM public.enrollment_applications a WHERE a.id = (entry->>'enrollment_application_id')::uuid;
  END IF;
  IF campus IS NULL AND entry->>'training_batch_id' IS NOT NULL THEN
    SELECT b.institution_id INTO campus FROM public.training_batches b WHERE b.id = (entry->>'training_batch_id')::uuid;
  END IF;
  IF actor IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = actor) THEN actor := NULL; END IF;
  IF campus IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.institutions i WHERE i.id = campus) THEN campus := NULL; END IF;

  INSERT INTO public.security_audit_logs (actor_user_id, institution_id, event, description, metadata)
  VALUES (actor, campus, 'activity.' || TG_TABLE_NAME || '.' || lower(TG_OP),
    CASE TG_OP WHEN 'INSERT' THEN 'Created ' WHEN 'UPDATE' THEN 'Updated ' ELSE 'Removed ' END
      || replace(TG_TABLE_NAME, '_', ' '),
    jsonb_strip_nulls(jsonb_build_object('record_id', entry->>'id', 'changed_fields', changed_fields)));
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'profiles','institutions','institution_user','courses','intake_periods','intake_period_course_quotas',
    'training_batches','batch_trainers','learner_profiles','learner_documents','enrollment_applications',
    'enrollment_batch_forwardings','announcements','competency_units','competency_tasks','competency_progress',
    'competency_charts','course_materials','operational_documents','outgoing_document_logs','offline_sync_mutations'
  ] LOOP
    IF to_regclass(format('public.%I', table_name)) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_system_activity ON public.%I', table_name);
      EXECUTE format('CREATE TRIGGER trg_system_activity AFTER INSERT OR UPDATE OR DELETE ON public.%I
        FOR EACH ROW EXECUTE FUNCTION enrollment_private.record_system_activity()', table_name);
    END IF;
  END LOOP;
END;
$$;

DROP POLICY IF EXISTS "Authenticated active users insert audit events" ON public.security_audit_logs;
CREATE POLICY "Authenticated active users insert audit events" ON public.security_audit_logs FOR INSERT TO authenticated
WITH CHECK (public.is_active_user() AND actor_user_id = auth.uid() AND NOT starts_with(event, 'activity.'));

-- Push subscriptions and deliveries are private. The worker sends generic messages with in-app links.
CREATE TABLE IF NOT EXISTS enrollment_private.push_subscriptions (
  endpoint text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  p256dh text NOT NULL,
  auth_key text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON enrollment_private.push_subscriptions (user_id);
ALTER TABLE enrollment_private.push_subscriptions ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS enrollment_private.push_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key text NOT NULL,
  endpoint text NOT NULL REFERENCES enrollment_private.push_subscriptions(endpoint) ON DELETE CASCADE,
  announcement_id uuid REFERENCES public.announcements(id) ON DELETE CASCADE,
  title text NOT NULL,
  body text NOT NULL,
  url text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_key, endpoint)
);
CREATE INDEX IF NOT EXISTS idx_push_deliveries_due ON enrollment_private.push_deliveries (next_attempt_at);
ALTER TABLE enrollment_private.push_deliveries ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.register_push_subscription(p_endpoint text, p_p256dh text, p_auth text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_active_user() THEN RAISE EXCEPTION 'Sign in online to enable notifications.'; END IF;
  IF p_endpoint IS NULL OR p_p256dh IS NULL OR p_auth IS NULL OR length(p_endpoint) > 2048
    OR p_endpoint !~ '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)/[^[:space:]]+$'
    OR p_p256dh !~ '^[A-Za-z0-9_-]{87}$' OR p_auth !~ '^[A-Za-z0-9_-]{22}$' THEN
    RAISE EXCEPTION 'This browser did not supply a supported push subscription.';
  END IF;
  INSERT INTO enrollment_private.push_subscriptions AS current_subscription (endpoint, user_id, p256dh, auth_key)
  VALUES (p_endpoint, auth.uid(), p_p256dh, p_auth)
  ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth_key = EXCLUDED.auth_key, updated_at = now()
  WHERE current_subscription.user_id = auth.uid();
  IF NOT FOUND THEN RAISE EXCEPTION 'Reset the notification subscription on this device and try again.'; END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.owns_push_subscription(p_endpoint text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT public.is_active_user() AND EXISTS (
    SELECT 1 FROM enrollment_private.push_subscriptions s WHERE s.endpoint = p_endpoint AND s.user_id = auth.uid()
  );
$$;

CREATE OR REPLACE FUNCTION public.remove_push_subscription(p_endpoint text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $$
  DELETE FROM enrollment_private.push_subscriptions WHERE endpoint = p_endpoint AND user_id = auth.uid();
$$;

REVOKE ALL ON FUNCTION public.register_push_subscription(text, text, text),
  public.owns_push_subscription(text), public.remove_push_subscription(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_push_subscription(text, text, text),
  public.owns_push_subscription(text), public.remove_push_subscription(text) TO authenticated;

CREATE OR REPLACE FUNCTION enrollment_private.announcement_push_recipient(a public.announcements, recipient uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles p
    WHERE p.id = recipient AND p.account_status = 'active' AND (
      (p.role IN ('scholar', 'applicant') AND a.target_roles && ARRAY['scholar', 'applicant']::text[])
      OR (p.role IN ('registrar', 'focal_person') AND p.role::text = ANY(a.target_roles))
    ) AND CASE WHEN a.training_batch_id IS NOT NULL THEN
      EXISTS (SELECT 1 FROM public.enrollment_applications e
        WHERE e.training_batch_id = a.training_batch_id AND e.learner_user_id = recipient AND e.application_status = 'confirmed'
          AND (e.archived_at IS NULL OR e.completed_at IS NOT NULL))
    ELSE
      a.institution_id IS NULL OR
      EXISTS (SELECT 1 FROM public.institution_user i WHERE i.user_id = recipient AND i.institution_id = a.institution_id)
      OR (p.role IN ('applicant','scholar') AND EXISTS (SELECT 1 FROM public.enrollment_applications e
        WHERE e.institution_id = a.institution_id AND e.learner_user_id = recipient AND e.archived_at IS NULL))
    END);
$$;

CREATE OR REPLACE FUNCTION enrollment_private.queue_announcement_push()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF NEW.is_draft OR NEW.published_at IS NULL OR NEW.archived_at IS NOT NULL
    OR (TG_OP = 'UPDATE' AND NOT OLD.is_draft AND OLD.published_at IS NOT NULL) THEN RETURN NEW; END IF;
  INSERT INTO enrollment_private.push_deliveries (event_key, endpoint, announcement_id, title, body, url, next_attempt_at)
  SELECT 'announcement-' || NEW.id, s.endpoint, NEW.id, 'TESDA Connect',
    'A new announcement is available.', '/announcements', GREATEST(now(), NEW.published_at)
  FROM enrollment_private.push_subscriptions s
  WHERE enrollment_private.announcement_push_recipient(NEW, s.user_id)
  ON CONFLICT (event_key, endpoint) DO NOTHING;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_queue_announcement_push ON public.announcements;
CREATE TRIGGER trg_queue_announcement_push AFTER INSERT OR UPDATE OF is_draft, published_at ON public.announcements
  FOR EACH ROW EXECUTE FUNCTION enrollment_private.queue_announcement_push();

CREATE OR REPLACE FUNCTION enrollment_private.queue_enrollment_push()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  notice text := CASE NEW.to_status
    WHEN 'verified' THEN 'Your enrollment requirements are completed.'
    WHEN 'confirmed' THEN 'Your enrollment has been confirmed.'
    WHEN 'returned' THEN 'Your enrollment needs corrections. Open TESDA Connect for details.'
    WHEN 'completed' THEN 'Your training course was marked complete.'
  END;
BEGIN
  IF notice IS NULL THEN RETURN NEW; END IF;
  INSERT INTO enrollment_private.push_deliveries (event_key, endpoint, title, body, url)
  SELECT 'enrollment-' || NEW.id, s.endpoint, 'TESDA Connect', notice, '/learner'
  FROM public.enrollment_applications a JOIN enrollment_private.push_subscriptions s ON s.user_id = a.learner_user_id
  WHERE a.id = NEW.enrollment_application_id
  ON CONFLICT (event_key, endpoint) DO NOTHING;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_queue_enrollment_push ON public.enrollment_status_histories;
CREATE TRIGGER trg_queue_enrollment_push AFTER INSERT ON public.enrollment_status_histories
  FOR EACH ROW EXECUTE FUNCTION enrollment_private.queue_enrollment_push();

CREATE OR REPLACE FUNCTION public.claim_push_deliveries(p_limit integer DEFAULT 24)
RETURNS TABLE (id uuid, event_key text, endpoint text, p256dh text, auth_key text, title text, body text, url text, attempts integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  DELETE FROM enrollment_private.push_deliveries d WHERE d.created_at < now() - interval '7 days'
    OR (d.attempts >= 5 AND d.next_attempt_at < now());
  RETURN QUERY
  WITH selected AS (
    SELECT d.id FROM enrollment_private.push_deliveries d
    JOIN enrollment_private.push_subscriptions s ON s.endpoint = d.endpoint
    JOIN public.profiles p ON p.id = s.user_id AND p.account_status = 'active'
    LEFT JOIN public.announcements a ON a.id = d.announcement_id
    WHERE d.attempts < 5 AND d.next_attempt_at <= now() AND
      (d.announcement_id IS NULL OR (NOT a.is_draft AND a.archived_at IS NULL AND a.published_at <= now()
        AND (a.expires_at IS NULL OR a.expires_at > now()) AND enrollment_private.announcement_push_recipient(a, s.user_id)))
    ORDER BY d.next_attempt_at, d.created_at
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 24), 1), 48)
    FOR UPDATE OF d SKIP LOCKED
  ), leased AS (
    UPDATE enrollment_private.push_deliveries d
    SET attempts = d.attempts + 1, next_attempt_at = now() + interval '2 minutes'
    FROM selected WHERE d.id = selected.id
    RETURNING d.*
  )
  SELECT d.id, d.event_key, d.endpoint, s.p256dh, s.auth_key, d.title, d.body, d.url, d.attempts
  FROM leased d JOIN enrollment_private.push_subscriptions s ON s.endpoint = d.endpoint;
END;
$$;

CREATE OR REPLACE FUNCTION public.finish_push_delivery(p_id uuid, p_attempt integer, p_outcome text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  delivery enrollment_private.push_deliveries;
BEGIN
  SELECT * INTO delivery FROM enrollment_private.push_deliveries d WHERE d.id = p_id AND d.attempts = p_attempt FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_outcome = 'expired' THEN
    DELETE FROM enrollment_private.push_subscriptions s WHERE s.endpoint = delivery.endpoint;
  ELSIF p_outcome IN ('sent','discard') THEN
    DELETE FROM enrollment_private.push_deliveries d WHERE d.id = delivery.id;
  ELSIF p_outcome = 'retry' THEN
    UPDATE enrollment_private.push_deliveries d SET next_attempt_at = now() + (2 ^ p_attempt) * interval '1 minute'
    WHERE d.id = delivery.id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_push_deliveries(integer), public.finish_push_delivery(uuid, integer, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_push_deliveries(integer), public.finish_push_delivery(uuid, integer, text) TO service_role;

NOTIFY pgrst, 'reload schema';
