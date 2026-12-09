-- 1.7.0: two-step sign-in for the owner.
-- Once the owner has a verified authenticator app (auth.mfa_factors), owner access needs a session that
-- has also passed the 6-digit code (JWT claim aal = 'aal2'). Every owner check in the database goes
-- through public.is_owner() (policies and owner functions alike), so this one change covers them all.
-- Owners who haven't turned it on are unaffected. Lost phone: remove the factor in the Supabase
-- dashboard (Authentication > Users > the owner > MFA factors), and the password works alone again.

create or replace function public.is_owner() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'owner')
     and (
       coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
       or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
     );
$$;
revoke all on function public.is_owner() from public, anon;
grant execute on function public.is_owner() to authenticated;
