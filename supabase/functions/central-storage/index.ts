import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkRateLimit } from "../_shared/rate-limit.ts";

const allowedOrigins = new Set([
  "https://gold-lotto.kr",
  "https://happyking2555-cell.github.io",
]);
function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
  if (origin && allowedOrigins.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}
function reply(body: unknown, status = 200, origin: string | null = null) {
  return new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}
const districts = ["east", "west", "south", "north"];
const districtNames: Record<string, string> = { east: "동구", west: "서구", south: "남구", north: "북구" };

function tokenSessionId(token: string): string {
  try {
    const payload = token.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
    const claims = JSON.parse(atob(payload));
    return String(claims.app_metadata?.gold_active_session_id ?? "");
  } catch { return ""; }
}
Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  if (origin && !allowedOrigins.has(origin)) {
    return new Response("origin not allowed", { status: 403, headers: { "Vary": "Origin" } });
  }
  const respond = (body: unknown, status = 200) => reply(body, status, origin);

  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(origin) });
  if (req.method !== "POST") return respond({ error: "허용되지 않은 요청입니다." }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL") ?? "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? (() => {
      try { return JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}").default ?? ""; }
      catch { return ""; }
    })();
    let serviceKey = "";
    try { serviceKey = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default ?? ""; }
    catch { serviceKey = ""; }
    if (!serviceKey) serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const authorization = req.headers.get("Authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!url || !anonKey || !serviceKey || !token) return respond({ error: "로그인 세션 또는 서버 설정을 확인해 주세요." }, 401);

    const userClient = createClient(url, anonKey, {
      global: { headers: { Authorization: "Bearer " + token } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await userClient.auth.getUser(token);
    if (authError || !authData.user) return respond({ error: "로그인 세션을 확인해 주세요." }, 401);
    const user = authData.user;

    const adminFetch: typeof fetch = (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.delete("Authorization");
      headers.set("apikey", serviceKey);
      return fetch(input, { ...init, headers });
    };
    const admin = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: adminFetch },
    });
    // Enforce the one-active-device rule on the server, not only in the browser.
    const { data: latestAuth, error: latestAuthError } = await admin.auth.admin.getUserById(user.id);
    if (latestAuthError || !latestAuth?.user) {
      return respond({ error: "로그인 회원 정보를 확인하지 못했습니다." }, 401);
    }
    // Authorization decisions must use the latest server-side account metadata,
    // not potentially stale app_metadata embedded in the presented JWT.
    const currentUser = latestAuth.user;
    // Admin sessions are independently valid; single-device enforcement applies
    // only to ordinary members.
    if (currentUser.app_metadata?.role !== "admin") {
      const presentedSessionId = tokenSessionId(token);
      const currentSessionId = String(currentUser.app_metadata?.gold_active_session_id ?? "");
      if (!presentedSessionId || !currentSessionId || presentedSessionId !== currentSessionId) {
        return respond({ error: "다른 기기에서 로그인했거나 세션이 만료되었습니다. 다시 로그인해 주세요." }, 409);
      }
    }
    if (currentUser.app_metadata?.must_change_password === true) {
      return respond({ error: "임시 비밀번호를 변경한 뒤 중앙 저장 기능을 이용해 주세요." }, 403);
    }
    const isAdmin = currentUser.app_metadata?.role === "admin";

    const body = await req.json();
    const action = String(body?.action ?? "");

    const centralLimits: Record<string, { limit: number; windowSeconds: number }> = {
      list: { limit: 60, windowSeconds: 60 },
      save: { limit: 20, windowSeconds: 60 },
      delete: { limit: 30, windowSeconds: 60 },
      delete_game: { limit: 30, windowSeconds: 60 },
    };
    const centralLimit = centralLimits[action];
    // Administrators are exempt from application-level request caps for
    // unrestricted management of all districts and Central storage.
    // Ordinary members retain per-action limits.
    if (centralLimit && !isAdmin) {
      try {
        const rate = await checkRateLimit(admin, serviceKey, "central-" + action, user.id, centralLimit.limit, centralLimit.windowSeconds);
        if (!rate.allowed) return respond({ error: "중앙 저장 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.", retry_after_seconds: rate.retryAfterSeconds }, 429);
      } catch (error) {
        console.error("central-storage rate limit:", error);
        return respond({ error: "요청 제한 서비스를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 503);
      }
    }

    if (action === "list") {
      let memberDistrict = "";
      if (!isAdmin) {
        if (currentUser.app_metadata?.member_plan_status !== "approved" || currentUser.app_metadata?.member_plan_activated !== true) {
          return respond({ error: "승인된 회원만 중앙 공간을 이용할 수 있습니다." }, 403);
        }
        const { data: sub, error: subError } = await admin.from("member_subscriptions")
          .select("tier,expires_at").eq("user_id", user.id).maybeSingle();
        if (subError || !sub || !districts.includes(String(sub.tier ?? "")) ||
            !sub.expires_at || new Date(sub.expires_at).getTime() <= Date.now()) {
          return respond({ error: "회원 이용권이 유효하지 않습니다." }, 403);
        }
        memberDistrict = String(sub.tier);
      }
      // Fetch every page so the administrator's all-member view is never silently
      // truncated at 500 batches. Ordinary members remain scoped to their own rows.
      const batches: any[] = [];
      const pageSize = 500;
      let offset = 0;
      while (true) {
        let query = admin.from("central_generated_batches")
          .select("id,user_id,district,method_key,method_label,games,game_count,created_at")
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(offset, offset + pageSize - 1);
        if (!isAdmin) query = query.eq("user_id", user.id);
        const { data, error } = await query;
        if (error) return respond({ error: "중앙 저장 목록을 불러오지 못했습니다: " + error.message }, 500);
        const page = data ?? [];
        batches.push(...page);
        if (page.length < pageSize) break;
        offset += pageSize;
      }
      const total = batches.reduce((sum: number, x: any) => sum + Number(x.game_count || 0), 0);
      return respond({ success: true, batches, member_total_games: total, remaining_games: Math.max(0, 100 - total), limit: 100, district: memberDistrict || null });
    }

    if (action === "save") {
      const requestId = String(body?.request_id ?? "");
      const methodKey = String(body?.method_key ?? "");
      const games = body?.games;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
        return respond({ error: "저장 요청 식별자가 올바르지 않습니다." }, 400);
      }
      if (!/^[a-z][a-z0-9_]{2,63}$/.test(methodKey)) {
        return respond({ error: "생성 방법 정보를 확인해 주세요." }, 400);
      }
      if (!Array.isArray(games) || games.length < 1 || games.length > 100) {
        return respond({ error: "한 번에 1~100게임만 저장할 수 있습니다." }, 400);
      }
      for (const game of games) {
        if (!Array.isArray(game) || game.length !== 6 ||
            game.some((n: unknown) => !Number.isInteger(n) || Number(n) < 1 || Number(n) > 45) ||
            new Set(game).size !== 6) {
          return respond({ error: "각 조합은 중복 없는 1~45 숫자 6개여야 합니다." }, 400);
        }
      }

      // Look up this user's own request for idempotency, but membership and expiry
      // are enforced below before either a new save or a replay is processed.
      const { data: priorRequest, error: priorRequestError } = await admin.from("central_save_requests")
        .select("request_payload").eq("user_id", user.id).eq("request_id", requestId).maybeSingle();
      if (priorRequestError) return respond({ error: "이전 저장 요청을 확인하지 못했습니다." }, 500);

      let retryDistrict = "";
      let retryMethodKey = "";
      if (priorRequest?.request_payload) {
        retryDistrict = String(priorRequest.request_payload.district ?? "");
        retryMethodKey = String(priorRequest.request_payload.method_key ?? "");
      } else {
        const { data: legacyBatch, error: legacyError } = await admin.from("central_generated_batches")
          .select("district,method_key").eq("user_id", user.id).eq("request_id", requestId).maybeSingle();
        if (legacyError) return respond({ error: "이전 저장 요청을 확인하지 못했습니다." }, 500);
        if (legacyBatch) {
          retryDistrict = String(legacyBatch.district ?? "");
          retryMethodKey = String(legacyBatch.method_key ?? "");
        }
      }
      const isRetry = districts.includes(retryDistrict) && retryMethodKey === methodKey;

      let tier = "";
      let methodDistrict = "";
      if (!isAdmin) {
        if (currentUser.app_metadata?.member_plan_status !== "approved" || currentUser.app_metadata?.member_plan_activated !== true) {
          return respond({ error: "승인된 회원만 중앙에 저장할 수 있습니다." }, 403);
        }
        const { data: subscription, error: subError } = await admin.from("member_subscriptions")
          .select("tier,expires_at").eq("user_id", user.id).maybeSingle();
        if (subError || !subscription) return respond({ error: "회원 이용권을 확인하지 못했습니다." }, 403);
        tier = String(subscription.tier ?? "");
        if (!districts.includes(tier)) return respond({ error: "회원 구역 정보가 올바르지 않습니다." }, 403);
        if (!subscription.expires_at || new Date(subscription.expires_at).getTime() <= Date.now()) {
          return respond({ error: "이용기간이 만료되어 중앙 저장을 사용할 수 없습니다." }, 403);
        }
      }

      // A completed request needs no current method configuration, but it still
      // passes the current membership and expiry gate above.
      if (!isRetry) {
        const { data: method, error: methodError } = await admin.from("central_generation_methods")
          .select("method_key,method_label,district").eq("method_key", methodKey).maybeSingle();
        if (methodError || !method || districts.indexOf(String(method.district ?? "")) < 0) {
          return respond({ error: "생성 방법 정보를 확인해 주세요." }, 403);
        }
        methodDistrict = String(method.district);
        const methodDistrictIndex = districts.indexOf(methodDistrict);
        const memberDistrictIndex = districts.indexOf(tier);
        if (!isAdmin && methodDistrictIndex > memberDistrictIndex) {
          return respond({ error: "현재 회원권에서 사용할 수 없는 생성 방법입니다." }, 403);
        }
      }

      // Replays retain the original request district. New admin saves use the
      // configured method district; new member saves use their approved tier.
      const saveDistrict = isRetry ? retryDistrict : (isAdmin ? methodDistrict : tier);
      const { data, error } = await admin.rpc("save_central_generated_batch_v2", {
        p_user_id: user.id, p_request_id: requestId, p_district: saveDistrict, p_method_key: methodKey, p_games: games,
      });
      if (error) {
        console.error("central-storage save:", error);
        return respond({ error: error.message || "중앙 저장에 실패했습니다." }, 409);
      }
      return respond({ success: true, district: saveDistrict, district_name: districtNames[saveDistrict], ...data });
    }

    if (action === "delete") {
      let memberDistrict = "";
      if (!isAdmin) {
        if (currentUser.app_metadata?.member_plan_status !== "approved" || currentUser.app_metadata?.member_plan_activated !== true) {
          return respond({ error: "유효한 회원만 중앙 저장 자료를 관리할 수 있습니다." }, 403);
        }
        const { data: subscription, error: subError } = await admin.from("member_subscriptions")
          .select("tier,expires_at").eq("user_id", user.id).maybeSingle();
        if (subError || !subscription || !districts.includes(String(subscription.tier ?? "")) ||
            !subscription.expires_at || new Date(subscription.expires_at).getTime() <= Date.now()) {
          return respond({ error: "회원 이용기간이 만료되어 중앙 저장 자료를 변경할 수 없습니다." }, 403);
        }
        memberDistrict = String(subscription.tier);
      }
      const id = String(body?.id ?? "");
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        return respond({ error: "삭제할 저장 번호를 확인해 주세요." }, 400);
      }
      const targetUserId = isAdmin ? String(body?.user_id ?? "") : user.id;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetUserId)) {
        return respond({ error: "삭제할 회원 정보를 확인해 주세요." }, 400);
      }
      const { data, error } = await admin.rpc("delete_central_generated_batch_v1", {
        p_user_id: targetUserId, p_batch_id: id,
      });
      if (error) return respond({ error: "중앙 저장 삭제에 실패했습니다: " + error.message }, 409);
      return respond({ success: true, ...data });
    }
    if (action === "delete_game") {
      if (!isAdmin && (currentUser.app_metadata?.member_plan_status !== "approved" || currentUser.app_metadata?.member_plan_activated !== true)) {
        return respond({ error: "유효한 회원만 중앙 저장 자료를 관리할 수 있습니다." }, 403);
      }
      if (!isAdmin) {
        const { data: subscription, error: subError } = await admin.from("member_subscriptions")
          .select("tier,expires_at").eq("user_id", user.id).maybeSingle();
        if (subError || !subscription || !districts.includes(String(subscription.tier ?? "")) ||
            !subscription.expires_at || new Date(subscription.expires_at).getTime() <= Date.now()) {
          return respond({ error: "회원 이용기간이 만료되어 중앙 저장 자료를 변경할 수 없습니다." }, 403);
        }
      }
      const id = String(body?.id ?? "");
      const targetUserId = isAdmin ? String(body?.user_id ?? "") : user.id;
      const index = Number(body?.game_index);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetUserId) ||
          !Number.isInteger(index) || index < 0 || index > 99) {
        return respond({ error: "삭제할 저장 번호를 확인해 주세요." }, 400);
      }
      const { data, error } = await admin.rpc("delete_central_generated_game_v1", {
        p_user_id: targetUserId, p_batch_id: id, p_game_index: index,
      });
      if (error) return respond({ error: error.message || "선택 번호 삭제에 실패했습니다." }, 409);
      return respond({ success: true, ...data });
    }

    return respond({ error: "요청을 확인해 주세요." }, 400);
  } catch (error) {
    console.error("central-storage error:", error);
    return respond({ error: "중앙 저장 처리 중 오류가 발생했습니다." }, 500);
  }
});
