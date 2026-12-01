-- Archive and permanently delete accounts (System Administrator only).
--
--  * ARCHIVE keeps the account and all its records, but the person can no longer sign in and the account
--    moves out of the main list. It can be restored at any time.
--  * DELETE removes the account for good. It is refused when the account has enrollment records, because
--    those must be kept. Archive such accounts instead.
-- Both are logged in the Activity Log. Safe to run more than once.

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS archive_reason text;

-- Only a System Administrator may change the archive fields (a person cannot un-archive themselves).
CREATE OR REPLACE FUNCTION public.guard_profile_archive_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF (NEW.archived_at IS DISTINCT FROM OLD.archived_at OR NEW.archive_reason IS DISTINCT FROM OLD.archive_reason)
     AND NOT (auth.role() = 'service_role' OR session_user IN ('postgres', 'supabase_admin') OR public.is_system_admin()) THEN
    RAISE EXCEPTION 'Only the System Administrator can archive or restore accounts.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_profile_archive_fields ON public.profiles;
CREATE TRIGGER trg_guard_profile_archive_fields
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_profile_archive_fields();

CREATE OR REPLACE FUNCTION public.admin_archive_account(p_user_id uuid, p_archive boolean, p_reason text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_target public.profiles%ROWTYPE;
BEGIN
  IF NOT public.is_system_admin() THEN
    RAISE EXCEPTION 'Only the System Administrator can archive or restore accounts.';
  END IF;
  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'You cannot archive your own account.';
  END IF;

  SELECT * INTO v_target FROM public.profiles WHERE id = p_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This account has no profile yet, so there is nothing to archive. You can delete it instead.';
  END IF;

  IF p_archive AND v_target.role = 'system_administrator' AND NOT EXISTS (
    SELECT 1 FROM public.profiles o
    WHERE o.role = 'system_administrator' AND o.account_status = 'active' AND o.archived_at IS NULL AND o.id <> p_user_id
  ) THEN
    RAISE EXCEPTION 'This is the last active System Administrator. Another one must stay active.';
  END IF;

  UPDATE public.profiles
  SET archived_at = CASE WHEN p_archive THEN now() ELSE NULL END,
      archive_reason = CASE WHEN p_archive THEN NULLIF(btrim(COALESCE(p_reason, '')), '') ELSE NULL END,
      account_status = CASE WHEN p_archive THEN 'inactive'::public.account_status ELSE 'active'::public.account_status END
  WHERE id = p_user_id;

  -- Stops any open sign-in and blocks new ones while archived.
  UPDATE auth.users
  SET banned_until = CASE WHEN p_archive THEN now() + interval '100 years' ELSE NULL END
  WHERE id = p_user_id;

  INSERT INTO public.security_audit_logs (actor_user_id, event, description, metadata)
  VALUES (auth.uid(),
          CASE WHEN p_archive THEN 'account.archived' ELSE 'account.restored' END,
          format('%s account: %s (%s)', CASE WHEN p_archive THEN 'Archived' ELSE 'Restored' END, v_target.email, v_target.full_name),
          jsonb_build_object('user_id', p_user_id, 'reason', NULLIF(btrim(COALESCE(p_reason, '')), '')));
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_delete_account(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_target public.profiles%ROWTYPE;
  v_email text;
BEGIN
  IF NOT public.is_system_admin() THEN
    RAISE EXCEPTION 'Only the System Administrator can delete accounts.';
  END IF;
  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'You cannot delete your own account.';
  END IF;

  SELECT * INTO v_target FROM public.profiles WHERE id = p_user_id;
  SELECT email INTO v_email FROM auth.users WHERE id = p_user_id;
  IF v_email IS NULL AND NOT FOUND THEN
    RAISE EXCEPTION 'This account no longer exists.';
  END IF;

  IF v_target.id IS NOT NULL AND v_target.role = 'system_administrator' AND NOT EXISTS (
    SELECT 1 FROM public.profiles o
    WHERE o.role = 'system_administrator' AND o.account_status = 'active' AND o.archived_at IS NULL AND o.id <> p_user_id
  ) THEN
    RAISE EXCEPTION 'This is the last active System Administrator. Another one must stay active.';
  END IF;

  IF EXISTS (SELECT 1 FROM public.enrollment_applications WHERE learner_user_id = p_user_id) THEN
    RAISE EXCEPTION 'This account has enrollment records that must be kept. Archive it instead of deleting it.';
  END IF;

  INSERT INTO public.security_audit_logs (actor_user_id, event, description, metadata)
  VALUES (auth.uid(), 'account.deleted',
          format('Deleted account: %s (%s)', COALESCE(v_target.email, v_email), COALESCE(v_target.full_name, 'no profile')),
          jsonb_build_object('user_id', p_user_id));

  BEGIN
    DELETE FROM auth.users WHERE id = p_user_id;
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE EXCEPTION 'This account is linked to other records that must be kept. Archive it instead of deleting it.';
  END;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_archive_account(uuid, boolean, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_delete_account(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_archive_account(uuid, boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_delete_account(uuid) TO authenticated;
