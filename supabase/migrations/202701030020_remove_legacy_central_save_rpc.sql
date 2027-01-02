-- Remove the obsolete pre-global-quota central save RPC.
-- Current Edge Functions call save_central_generated_batch_v2; this legacy
-- four-argument RPC is not used and has weaker per-district quota semantics.
-- Dropping it removes an unnecessary SECURITY DEFINER entry point.
drop function if exists public.save_central_generated_batch(uuid, uuid, text, jsonb);
