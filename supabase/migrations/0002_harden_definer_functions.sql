-- rls helper functions are only meant to run inside policies, never via /rest/v1/rpc
revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.my_workspace_ids() from public, anon;
revoke execute on function public.i_manage_workspace(uuid) from public, anon;
revoke execute on function public.touch_updated_at() from public, anon, authenticated;
