-- Gold Lotto: serialize whole-batch deletion with saves and single-game deletion.
-- Service-role only; ownership is enforced by the Edge Function before this RPC.
create or replace function public.delete_central_generated_batch_v1(
  p_user_id uuid, p_batch_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_deleted integer := 0;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception '서버 삭제 요청만 허용됩니다.' using errcode = '42501';
  end if;
  if p_user_id is null or p_batch_id is null then
    raise exception '회원 및 저장 묶음 정보가 필요합니다.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  delete from public.central_generated_batches
   where id = p_batch_id and user_id = p_user_id;
  get diagnostics v_deleted = row_count;

  return jsonb_build_object('success', true, 'deleted', v_deleted > 0);
end;
$$;

revoke all on function public.delete_central_generated_batch_v1(uuid,uuid) from public, anon, authenticated;
grant execute on function public.delete_central_generated_batch_v1(uuid,uuid) to service_role;
