-- Live updates for the admin Users page.
-- Adds the profiles table to Supabase Realtime so a new account appears for the administrator
-- without refreshing the page. Row Level Security still applies: each person only receives the
-- changes for rows they are allowed to read.
-- Safe to run more than once.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'profiles'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.profiles;
  END IF;
END $$;
