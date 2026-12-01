# Deployment & Data Migration Guide — TCTESDAConnect

## 1. Environment Variables (`frontend/.env.local`)

Copy `frontend/.env.example` to `frontend/.env.local` for local development or inject into **Cloudflare Pages** project settings (Production & Preview):

| Variable | Required | Exposure | Description |
| :--- | :---: | :---: | :--- |
| `VITE_SUPABASE_URL` | Yes | Public Client | Supabase project API URL (`https://<ref>.supabase.co`). |
| `VITE_SUPABASE_ANON_KEY` | Yes | Public Client | Supabase anon/publishable key. RLS protects all data. |
| `VITE_APP_NAME` | No | Public Client | Defaults to `TCTESDAConnect`. |
| `VITE_OFFLINE_MAX_TTL_HOURS` | No | Public Client | Shared-device offline session timeout window (default `12`). |
| `VITE_SENTRY_DSN` | No | Public Client | Optional Sentry DSN (disabled when empty). |

**Security Rule:** Never expose `SUPABASE_SERVICE_ROLE_KEY` in `frontend/` or Cloudflare Pages client variables. Set `SUPABASE_SERVICE_ROLE_KEY` strictly inside **Supabase Edge Function Secrets**.

---

## 2. Supabase Free Backend Setup

1. Link your Supabase project (`npx supabase link --project-ref <project-ref>`).
2. Push migrations in `supabase/migrations/` (`202611160001` through `202611160009`):
   ```bash
   npx supabase db push
   ```
3. Run non-secret reference seed (`BST` and `MIF` institutions + program catalog):
   ```bash
   psql "$SUPABASE_DB_URL" -f supabase/seed.sql
   ```
4. Deploy Edge Functions (`admin-user-management`, `offline-sync`):
   ```bash
   npx supabase functions deploy admin-user-management
   npx supabase functions deploy offline-sync
   ```
5. Verify RLS coverage via `supabase/tests/rls_verification.sql`.
6. *(Optional, for demos/testing)* Create one demo account per role plus sample data
   (batch `DEMO-SMAW-B1`, a confirmed scholar enrollment, an applicant draft, a trainer
   assignment and a published announcement). Run it on your own machine with the
   **service role** key from Supabase → Project Settings → API. Never commit that key or
   put it in `frontend/`.
   ```powershell
   $env:SUPABASE_URL="https://<project-ref>.supabase.co"
   $env:SUPABASE_SERVICE_ROLE_KEY="<service-role-key>"
   node supabase/scripts/seed-demo-accounts.mjs            # dry run: shows the plan
   node supabase/scripts/seed-demo-accounts.mjs --apply    # creates accounts, prints passwords once
   ```
   - Accounts are `demo.<role>@tesda-connect.local` (`--email-domain` to change it):
     `sysadmin`, `instadmin`, `registrar`, `focal`, `trainer`, `scholar`, `applicant`.
   - Passwords are random and shown **only once** in the terminal. Re-running keeps
     existing passwords; `--reset-passwords` issues new ones.
   - After the demo, disable them: `node supabase/scripts/seed-demo-accounts.mjs --apply --deactivate`.
   - Tests: `node --test supabase/scripts/seed-demo-accounts.test.mjs`.

---

## 3. Cloudflare Pages Deployment (Frontend PWA)

- **Build command:** `npm run build`
- **Build output directory:** `dist`
- **Root directory:** `frontend`
- **Node version:** `20` or `22`
- **SPA Routing:** Included via `frontend/public/_redirects` (`/* /index.html 200`).
- **Automated CI:** `.github/workflows/frontend-supabase.yml` runs `tsc`, `eslint`, `vitest`, and `vite build` on every push/PR touching `frontend/` or `supabase/`.

---

## 4. Legacy MySQL -> Supabase PostgreSQL ETL & Rollback Checklist

1. Place legacy Laravel application into maintenance mode and take a consistent MySQL backup (`mysqldump --single-transaction tesda_connect_v2 > backup_pre_cutover.sql`) plus an archive of `tesda-connect/storage/app/private/`.
2. Ignore stale `database/database.sqlite` (misses migration #33 and contains inverted `MIF=1, BST=2` IDs).
3. Run ETL mapping `institutions`, `profiles` (creating `auth.users` identities and mapping legacy `administrator` -> `system_administrator`), `courses`, `training_batches` (normalizing `'ongoing'` -> `'in_training'`), `learner_profiles`, `enrollment_applications`, `competency_*`, `attendance_records`, `training_certificates`, `announcements`, and `operational_documents` using `legacy_id` traceability columns.
4. Upload private files into matching private Supabase Storage buckets (`learner-documents`, `operational-documents`, `course-materials`, `announcement-attachments`, `forwarding-summaries`).
5. **Reconciliation Gate:** Confirm matching record counts, `scholar_id` uniqueness, `uli_number` uniqueness, and `certificate_number` integrity before switching DNS/traffic to Cloudflare Pages.
6. **Rollback:** Keep the legacy Laravel database snapshot untouched for 14–30 days; switch DNS / Cloudflare route back to Laravel immediately if critical issues arise.

### Enrollment and batch updates

Apply `20261125170706_defense_enrollment_workflow.sql` before
`20261125174724_trainee_directory_batch_engagement.sql` on a database with the preceding schema.
Deploy the updated `offline-sync` Edge Function before publishing the frontend.
Keep existing enrollment records and migration history when updating a configured production project.

### Browser push notifications

- Generate a VAPID key pair using `npx web-push@3.6.7 generate-vapid-keys`.
  Set the public key as `VITE_WEB_PUSH_PUBLIC_KEY` in the frontend build.
- Set `WEB_PUSH_PUBLIC_KEY`, `WEB_PUSH_PRIVATE_KEY`, `WEB_PUSH_SUBJECT` (a support contact URI such as `mailto:support@example.com`),
  and a random `PUSH_DISPATCH_SECRET` in Supabase Edge Function secrets. Keep the private key and dispatch secret server-side.
- Deploy `web-push-dispatch` with the function configuration checked into `supabase/config.toml`.
- Enable the Supabase Cron and pg_net extensions. Store the project URL as `tesda_project_url` and the same dispatch secret as
  `tesda_push_dispatch_secret` in Supabase Vault. Schedule this SQL once in the project SQL Editor.

```sql
select cron.schedule('tesda-web-push', '* * * * *', $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'tesda_project_url') || '/functions/v1/web-push-dispatch',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-tesda-push-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'tesda_push_dispatch_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 40000
  );
$job$);
```

After deploying, sign in on a supported HTTPS browser and enable push using the bell.
Publish a test batch announcement and check delivery on a subscribed learner's device in the assigned batch.
