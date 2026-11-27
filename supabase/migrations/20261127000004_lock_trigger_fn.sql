-- ClearSweep v0.1.0 — lock down trigger functions (revoke execute from API roles)

revoke execute on function public.handle_new_user() from authenticated, anon, public;
revoke execute on function public.touch_updated_at() from authenticated, anon, public;
