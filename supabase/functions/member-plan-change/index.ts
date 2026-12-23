import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ error: "허용되지 않은 요청입니다." }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !anonKey || !serviceKey) return reply({ error: "서버 설정을 확인해 주세요." }, 500);
    const authorization = req.headers.get("Authorization");
    if (!authorization) return reply({ error: "로그인이 필요합니다." }, 401);
    const userClient = createClient(url, anonKey, { global: { headers: { Authorization: authorization } }, auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await userClient.auth.getUser();
    if (authError || !authData.user) return reply({ error: "로그인 정보를 확인해 주세요." }, 401);
    const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const userId = authData.user.id;
    const { data: subscription, error: subError } = await admin.from("member_subscriptions").select("user_id").eq("user_id", userId).maybeSingle();
    if (subError) return reply({ error: "이용기간 상태를 확인하지 못했습니다." }, 500);
    if (subscription || authData.user.app_metadata?.member_plan_activated) return reply({ error: "운영자가 이용기간을 부여한 뒤에는 회원권을 변경할 수 없습니다." }, 409);
    if (authData.user.app_metadata?.member_plan_change_used) return reply({ error: "회원권 변경은 1회만 가능합니다. 이미 변경을 사용했습니다." }, 409);
    const body = await req.json();
    const tier = body?.tier, period = body?.period;
    const valid = { beginner_month: "beginner", middle_year: "middle", advanced_year: "advanced" } as Record<string,string>;
    if (!period || valid[period] !== tier) return reply({ error: "회원권 선택을 확인해 주세요." }, 400);
    const metadata = authData.user.user_metadata ?? {};
    const currentPeriod = metadata.requested_period;
    const currentTier = metadata.requested_tier;
    if (!currentPeriod || !currentTier) return reply({ error: "기존 회원권 신청 정보가 없어 변경할 수 없습니다. 운영자에게 문의해 주세요." }, 409);
    if (currentPeriod === period) return reply({ error: "현재 신청한 회원권과 같은 등급입니다." }, 400);
    const { error: updateError } = await admin.auth.admin.updateUserById(userId, {
      user_metadata: { ...metadata, requested_tier: tier, requested_period: period },
      app_metadata: { ...(authData.user.app_metadata ?? {}), member_plan_change_used: true, member_plan_request: { tier, period } },
    });
    if (updateError) return reply({ error: "회원권 변경 저장에 실패했습니다." }, 500);
    return reply({ success: true, tier, period, change_used: true });
  } catch (error) {
    console.error("member-plan-change error:", error);
    return reply({ error: "회원권 변경 처리 중 오류가 발생했습니다." }, 500);
  }
});
