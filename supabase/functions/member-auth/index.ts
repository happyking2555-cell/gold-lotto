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
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}

function normalizePhone(value: unknown): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (/^010\d{8}$/.test(digits)) return `+82${digits.slice(1)}`;
  if (/^82\d{9,10}$/.test(digits)) return `+${digits}`;
  if (/^\+82\d{9,10}$/.test(String(value ?? ""))) return String(value);
  return "";
}

const validPlans: Record<string, string> = {
  east_month: "east",
  west_month: "west",
  south_month: "south",
  north_month: "north",
};

async function listAllAuthUsers(admin: any): Promise<{ users: any[]; error: any }> {
  const users: any[] = [];
  for (let page = 1; page <= 1000; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 500 });
    if (error) return { users: [], error };
    const batch = data?.users ?? [];
    users.push(...batch);
    if (batch.length < 500) return { users, error: null };
  }
  return { users: [], error: new Error("회원 목록 페이지 한도를 초과했습니다.") };
}

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  if (origin && !allowedOrigins.has(origin)) {
    return new Response("origin not allowed", { status: 403, headers: { "Vary": "Origin" } });
  }
  const respond = (body: unknown, status = 200) => reply(body, status, origin);

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders(origin) });
  }
  if (req.method !== "POST") {
    return respond({ error: "허용되지 않은 요청입니다." }, 405);
  }

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ??
      (() => {
        try {
          const keys = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}");
          return keys.default ?? "";
        } catch {
          return "";
        }
      })();

    // Supabase injects named secret keys into Edge Functions automatically.
    // Keep the legacy service-role key as a fallback for older projects.
    let serviceKey = "";
    try {
      const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
      serviceKey = secretKeys.default ?? "";
    } catch (error) {
      console.error("member-auth: could not read SUPABASE_SECRET_KEYS:", error);
    }
    if (!serviceKey) {
      serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    }

    if (!url || !anonKey || !serviceKey) {
      console.error("member-auth: required Supabase environment variable is missing", {
        hasUrl: Boolean(url),
        hasPublishableKey: Boolean(anonKey),
        hasSecretKey: Boolean(serviceKey),
      });
      return respond({ error: "서버 키 설정을 읽지 못했습니다. 운영자 설정을 확인해 주세요." }, 500);
    }

    const body = await req.json();
    const action = body?.action;
    const phone = normalizePhone(body?.phone);
    const password = String(body?.password ?? "");

    if (!["signup", "login", "reset_request", "change_password", "check_session", "submit_payment", "payment_summary", "withdraw"].includes(action)) {
      return respond({ error: "요청을 확인해 주세요." }, 400);
    }
    if (!phone && !["change_password", "check_session", "submit_payment", "payment_summary", "withdraw"].includes(action)) {
      return respond({ error: "휴대폰 번호를 확인해 주세요. 010 뒤 8자리를 입력해 주세요." }, 400);
    }
    if (["signup", "login"].includes(action) && password.length < 8) {
      return respond({ error: "비밀번호는 8자 이상 입력해 주세요." }, 400);
    }

    const publicClient = createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    // New sb_secret keys are not JWTs: send them as apikey only.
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
    const applyRateLimit = async (
      scope: string,
      identity: string,
      limit: number,
      windowSeconds: number,
    ) => {
      try {
        return await checkRateLimit(admin, serviceKey, scope, identity, limit, windowSeconds);
      } catch (error) {
        console.error("member-auth rate limit:", error);
        return null;
      }
    };

    const publicRateLimits: Record<string, { limit: number; windowSeconds: number }> = {
      login: { limit: 10, windowSeconds: 900 },
      signup: { limit: 3, windowSeconds: 3600 },
      reset_request: { limit: 3, windowSeconds: 900 },
    };
    const publicLimit = publicRateLimits[String(action)];
    if (publicLimit) {
      const rate = await applyRateLimit("auth-" + String(action), phone, publicLimit.limit, publicLimit.windowSeconds);
      if (!rate) return respond({ error: "요청 제한 서비스를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 503);
      if (!rate.allowed) {
        return respond({
          error: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
          retry_after_seconds: rate.retryAfterSeconds,
        }, 429);
      }
    }

    // Supplement phone-based limits with the ingress client IP when Supabase
    // supplies Cloudflare's connecting-IP header. Phone limits remain active
    // when this optional header is absent.
    const clientIp = (req.headers.get("cf-connecting-ip") ?? "").trim();
    if (publicLimit && clientIp && clientIp.length <= 64) {
      const ipLimits: Record<string, { limit: number; windowSeconds: number }> = {
        login: { limit: 60, windowSeconds: 900 },
        signup: { limit: 10, windowSeconds: 3600 },
        reset_request: { limit: 20, windowSeconds: 900 },
      };
      const ipLimit = ipLimits[String(action)];
      if (ipLimit) {
        const ipRate = await applyRateLimit("auth-ip-" + String(action), clientIp, ipLimit.limit, ipLimit.windowSeconds);
        if (!ipRate) return respond({ error: "요청 제한 서비스를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 503);
        if (!ipRate.allowed) {
          return respond({
            error: "이 네트워크에서 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
            retry_after_seconds: ipRate.retryAfterSeconds,
          }, 429);
        }
      }
    }

    if (action === "withdraw") {
      const authorization = req.headers.get("Authorization") ?? "";
      const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (!accessToken) return respond({ error: "로그인 세션을 확인해 주세요." }, 401);

      const { data: authData, error: authError } = await publicClient.auth.getUser(accessToken);
      if (authError || !authData.user) return respond({ error: "로그인 세션이 만료되었습니다. 다시 로그인해 주세요." }, 401);

      const { data: latestData, error: latestError } = await admin.auth.admin.getUserById(authData.user.id);
      if (latestError || !latestData.user) return respond({ error: "회원 정보를 확인하지 못했습니다." }, 401);
      const member = latestData.user;

      if (member.app_metadata?.role === "admin") {
        return respond({ error: "관리자 계정은 회원 탈퇴 기능으로 삭제할 수 없습니다." }, 403);
      }

      const tokenSessionId = (() => {
        try {
          const payload = accessToken.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
          return String(JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "="))).app_metadata?.gold_active_session_id ?? "");
        } catch { return ""; }
      })();
      const currentSessionId = String(member.app_metadata?.gold_active_session_id ?? "");
      if (!tokenSessionId || !currentSessionId || tokenSessionId !== currentSessionId) {
        return respond({ error: "로그인 세션이 변경되었습니다. 다시 로그인해 주세요." }, 409);
      }

      // Delete the authenticated member's Auth identity. Database FK policies
      // cascade personal profile, subscription, consent and Central data;
      // legally retained payment evidence is detached from the deleted user.
      // Deleting the Auth identity prevents any future login with this account.
      const { error: deleteError } = await admin.auth.admin.deleteUser(member.id);
      if (deleteError) {
        console.error("member-auth self withdrawal:", deleteError.message);
        return respond({ error: "탈퇴 처리에 실패했습니다. 잠시 후 다시 시도해 주세요." }, 500);
      }
      return respond({ success: true, status: "withdrawn", message: "탈퇴가 완료되었습니다. 기존 계정으로는 다시 로그인할 수 없습니다." });
    }

    if (action === "payment_summary") {
      const authorization = req.headers.get("Authorization") ?? "";
      const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (!accessToken) return respond({ error: "로그인 세션을 확인해 주세요." }, 401);
      const { data: authData, error: authError } = await publicClient.auth.getUser(accessToken);
      if (authError || !authData.user) return respond({ error: "로그인 세션이 만료되었습니다. 다시 로그인해 주세요." }, 401);
      const { data: latestData, error: latestError } = await admin.auth.admin.getUserById(authData.user.id);
      if (latestError || !latestData.user) return respond({ error: "회원 정보를 확인하지 못했습니다." }, 401);
      const member = latestData.user;
      if (member.app_metadata?.must_change_password === true) {
        return respond({ error: "임시 비밀번호를 변경한 뒤 이용해 주세요." }, 403);
      }
      if (member.app_metadata?.role === "admin") return respond({ error: "관리자 계정에는 회원 이월 잔액이 없습니다." }, 403);
      const tokenSessionId = (() => {
        try {
          const payload = accessToken.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
          return String(JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "="))).app_metadata?.gold_active_session_id ?? "");
        } catch { return ""; }
      })();
      const currentSessionId = String(member.app_metadata?.gold_active_session_id ?? "");
      if (!tokenSessionId || !currentSessionId || tokenSessionId !== currentSessionId) {
        return respond({ error: "로그인 세션이 변경되었습니다. 다시 로그인해 주세요." }, 409);
      }
      const { data: rows, error: summaryError } = await admin.rpc("get_member_payment_summary", {
        p_user_ids: [member.id],
      });
      if (summaryError) {
        console.error("member-auth payment summary:", summaryError.message);
        return respond({ error: "이월 잔액을 불러오지 못했습니다." }, 500);
      }
      const summary = Array.isArray(rows) ? rows.find((row: any) => row.user_id === member.id) : null;
      return respond({
        success: true,
        credit_balance: Number(summary?.credit_balance ?? 0),
      });
    }

    if (action === "check_session") {
      const authorization = req.headers.get("Authorization") ?? "";
      const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (!accessToken) return respond({ active: false }, 401);
      const { data: tokenData, error: tokenError } = await publicClient.auth.getUser(accessToken);
      if (tokenError || !tokenData.user) return respond({ active: false }, 401);
      const { data: latestData, error: latestError } = await admin.auth.admin.getUserById(tokenData.user.id);
      if (latestError || !latestData.user) return respond({ active: false }, 401);
      const member = latestData.user;
      // Administrators may keep multiple concurrent sessions. Ordinary members
      // must present the one currently registered active-session identifier.
      if (member.app_metadata?.role !== "admin") {
        let tokenSession = "";
        try {
          const encodedClaims = accessToken.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
          const tokenClaims = JSON.parse(atob(encodedClaims.padEnd(Math.ceil(encodedClaims.length / 4) * 4, "=")));
          tokenSession = tokenClaims.app_metadata?.gold_active_session_id ?? "";
        } catch {
          return respond({ active: false }, 401);
        }
        const latestSession = member.app_metadata?.gold_active_session_id;
        if (!tokenSession || !latestSession || tokenSession !== latestSession) {
          return respond({ active: false, error: "다른 기기에서 로그인하여 현재 기기의 접속이 종료되었습니다." }, 409);
        }
      }
      if (member.app_metadata?.role !== "admin") {
        const planStatus = member.app_metadata?.member_plan_status;
        if (planStatus !== "approved") {
          return respond({ active: false, expired: planStatus === "retained", error: "회원권 이용 승인이 유효하지 않습니다." }, 403);
        }
        const { data: subscription, error: subscriptionError } = await admin.from("member_subscriptions")
          .select("expires_at,next_tier,next_starts_at,next_expires_at").eq("user_id", member.id).maybeSingle();
        if (subscriptionError) {
          console.error("member-auth subscription check:", member.id, subscriptionError.message);
          return respond({ active: false, error: "회원권 이용기간을 확인하지 못했습니다." }, 503);
        }
        if (!subscription?.expires_at) {
          return respond({ active: false, expired: true, error: "유효한 회원권 이용기간이 없습니다." }, 403);
        }
        if (subscription.next_tier && subscription.next_starts_at &&
            new Date(subscription.next_starts_at).getTime() <= Date.now()) {
          const { error: promoteError } = await admin.from("member_subscriptions").update({
            tier: subscription.next_tier,
            starts_at: subscription.next_starts_at,
            expires_at: subscription.next_expires_at,
            next_tier: null,
            next_starts_at: null,
            next_expires_at: null,
            updated_at: new Date().toISOString(),
          }).eq("user_id", member.id);
          if (promoteError) {
            console.error("member-auth promote scheduled tier:", member.id, promoteError.message);
            return respond({ active: false, error: "예약된 회원권 변경을 확인하지 못했습니다." }, 503);
          }
          subscription.expires_at = subscription.next_expires_at;
          subscription.next_tier = null;
          subscription.next_starts_at = null;
          subscription.next_expires_at = null;
        }
        const expiryMs = new Date(subscription.expires_at).getTime();
        if (!Number.isFinite(expiryMs) || expiryMs <= Date.now()) {
          const { error: retainError } = await admin.auth.admin.updateUserById(member.id, {
            app_metadata: { ...(member.app_metadata ?? {}), member_plan_status: "retained" },
          });
          if (retainError) console.error("member-auth retain expired member:", member.id, retainError.message);
          return respond({ active: false, expired: true, error: "회원권 이용기간이 만료되었습니다." }, 403);
        }
      }
      return respond({ active: true });
    }

    if (action === "submit_payment") {
      const authorization = req.headers.get("Authorization") ?? "";
      const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (!accessToken) return respond({ error: "로그인 세션을 확인해 주세요." }, 401);
      const { data: authData, error: authError } = await publicClient.auth.getUser(accessToken);
      if (authError || !authData.user) return respond({ error: "로그인 세션이 만료되었습니다. 다시 로그인해 주세요." }, 401);
      const { data: latestData, error: latestError } = await admin.auth.admin.getUserById(authData.user.id);
      if (latestError || !latestData.user) return respond({ error: "회원 정보를 확인하지 못했습니다." }, 401);
      const member = latestData.user;
      if (member.app_metadata?.must_change_password === true) {
        return respond({ error: "임시 비밀번호를 변경한 뒤 이용해 주세요." }, 403);
      }
      if (member.app_metadata?.role === "admin") return respond({ error: "관리자 계정은 회원권 결제를 신청할 수 없습니다." }, 403);
      if (member.app_metadata?.member_plan_status === "suspended") return respond({ error: "이용 정지 상태에서는 결제를 신청할 수 없습니다." }, 403);
      const tokenSessionId = (() => {
        try {
          const payload = accessToken.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
          return String(JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "="))).app_metadata?.gold_active_session_id ?? "");
        } catch { return ""; }
      })();
      const currentSessionId = String(member.app_metadata?.gold_active_session_id ?? "");
      if (!tokenSessionId || !currentSessionId || tokenSessionId !== currentSessionId) {
        return respond({ error: "로그인 세션이 변경되었습니다. 다시 로그인해 주세요." }, 409);
      }

      const paymentRate = await applyRateLimit("payment-submit", member.id, 3, 3600);
      if (!paymentRate) return respond({ error: "요청 제한 서비스를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 503);
      if (!paymentRate.allowed) {
        return respond({
          error: "입금 신청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
          retry_after_seconds: paymentRate.retryAfterSeconds,
        }, 429);
      }

      const tier = String(body?.tier ?? "");
      const period = String(body?.period ?? "");
      const declaredAmount = Number(body?.declared_amount);
      const depositorName = String(body?.depositor_name ?? "").trim();
      if (!validPlans[period] || validPlans[period] !== tier) {
        return respond({ error: "신청할 회원권 등급을 다시 확인해 주세요." }, 400);
      }
      if (!Number.isSafeInteger(declaredAmount) || declaredAmount < 1 || declaredAmount > 100000000) {
        return respond({ error: "입금 예정 금액을 원 단위 숫자로 입력해 주세요." }, 400);
      }
      if (!depositorName || depositorName.length > 80) {
        return respond({ error: "실제 입금자명을 입력해 주세요." }, 400);
      }

      const { data: request, error: requestError } = await admin.from("member_payment_requests")
        .insert({
          user_id: member.id,
          requested_tier: tier,
          requested_period: period,
          declared_amount: declaredAmount,
          depositor_name: depositorName,
        })
        .select("id,requested_tier,requested_period,declared_amount,depositor_name,submitted_at,status")
        .single();
      if (requestError) {
        if (requestError.code === "23505") {
          return respond({ error: "아직 처리되지 않은 입금 신청이 있습니다. 운영자 확인을 기다려 주세요." }, 409);
        }
        console.error("member-auth submit payment:", requestError.message);
        return respond({ error: "입금 신청을 저장하지 못했습니다. 다시 시도해 주세요." }, 500);
      }
      const { error: displayMetaError } = await admin.auth.admin.updateUserById(member.id, {
        user_metadata: {
          ...(member.user_metadata ?? {}),
          payment_completed: true,
          depositor_name: depositorName,
          payment_submitted_at: request.submitted_at,
          requested_tier: tier,
          requested_period: period,
        },
      });
      if (displayMetaError) console.error("member-auth payment display metadata:", displayMetaError.message);
      return respond({ success: true, payment_request: request });
    }

    if (action === "reset_request") {
      const generic = { success: true, message: "신청이 접수되었습니다. 가입 정보가 확인되면 운영자가 처리합니다." };
      // Resolve the account through the indexed profile phone instead of
      // enumerating every Auth user for each public reset request.
      const { data: profile, error: profileLookupError } = await admin.from("profiles")
        .select("id").eq("phone", phone).maybeSingle();
      if (profileLookupError) {
        console.error("member-auth reset profile lookup:", profileLookupError.message);
        return respond(generic);
      }
      if (profile?.id) {
        const { data: targetData, error: targetError } = await admin.auth.admin.getUserById(profile.id);
        const target = targetData?.user;
        if (!targetError && target) {
          const requestedAt = target.app_metadata?.password_reset_requested_at;
          const requestedMs = requestedAt ? new Date(requestedAt).getTime() : 0;
          if (!requestedMs || Date.now() - requestedMs >= 15 * 60 * 1000) {
            const { error } = await admin.auth.admin.updateUserById(target.id, {
              app_metadata: { ...(target.app_metadata ?? {}), password_reset_requested_at: new Date().toISOString() },
            });
            if (error) console.error("member-auth reset request save:", error.message);
          }
        }
      }
      return respond(generic);
    }
    if (action === "change_password") {
      const authorization = req.headers.get("Authorization") ?? "";
      const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      const newPassword = String(body?.new_password ?? "");
      if (!accessToken) return respond({ error: "로그인 세션을 확인해 주세요." }, 401);
      if (newPassword.length < 8) return respond({ error: "새 비밀번호는 8자 이상 입력해 주세요." }, 400);
      const { data: authData, error: authError } = await publicClient.auth.getUser(accessToken);
      if (authError || !authData.user) return respond({ error: "로그인 세션이 만료되었습니다. 다시 로그인해 주세요." }, 401);
      const { data: latestData, error: latestError } = await admin.auth.admin.getUserById(authData.user.id);
      if (latestError || !latestData.user) return respond({ error: "현재 회원 정보를 확인하지 못했습니다." }, 401);
      const currentUser = latestData.user;
      let presentedSessionId = "";
      try {
        const payload = accessToken.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
        presentedSessionId = String(JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "="))).app_metadata?.gold_active_session_id ?? "");
      } catch { return respond({ error: "로그인 세션을 확인해 주세요." }, 401); }
      const isAdmin = currentUser.app_metadata?.role === "admin";
      const currentSessionId = String(currentUser.app_metadata?.gold_active_session_id ?? "");
      if (!isAdmin && (!presentedSessionId || !currentSessionId || presentedSessionId !== currentSessionId)) {
        return respond({ error: "다른 기기에서 로그인했거나 세션이 만료되었습니다. 다시 로그인해 주세요." }, 409);
      }
      if (!currentUser.app_metadata?.must_change_password) return respond({ error: "비밀번호 변경이 필요한 계정이 아닙니다." }, 403);
      const nextAppMetadata = isAdmin
        ? { ...(currentUser.app_metadata ?? {}), must_change_password: false }
        : { ...(currentUser.app_metadata ?? {}), must_change_password: false, gold_active_session_id: crypto.randomUUID() };
      const { error } = await admin.auth.admin.updateUserById(currentUser.id, {
        password: newPassword,
        app_metadata: nextAppMetadata,
      });
      if (error) return respond({ error: "새 비밀번호 저장에 실패했습니다. 다시 시도해 주세요." }, 500);
      return respond({ success: true, message: "비밀번호가 변경되었습니다. 다시 로그인해 주세요." });
    }


    if (action === "signup") {
      const tier = String(body?.tier ?? "");
      const period = String(body?.period ?? "");

      if (!validPlans[period] || validPlans[period] !== tier) {
        return respond({ error: "선택한 회원권과 이용기간을 확인해 주세요." }, 400);
      }
      // Consent is checked again on the server so direct Edge Function calls
      // cannot bypass the required signup acknowledgements.
      const consent = body?.consent;
      if (consent?.terms !== true || consent?.privacy !== true || consent?.membership !== true) {
        return respond({ error: "이용약관, 개인정보 수집·이용, 회원권 안내에 모두 동의해 주세요." }, 400);
      }
      const configuredAdminPhone = normalizePhone(Deno.env.get("GOLD_ADMIN_PHONE"));
      if (configuredAdminPhone && configuredAdminPhone === phone) {
        return respond({ error: "관리자 계정은 공개 회원가입으로 만들 수 없습니다. 기존에 지정된 관리자 계정으로 로그인해 주세요." }, 403);
      }
      const consentedAt = new Date().toISOString();

      const { data: created, error: createError } = await admin.auth.admin.createUser({
        phone,
        password,
        phone_confirm: true,
        app_metadata: {},
        user_metadata: {
          requested_tier: tier,
          requested_period: period,
          signup_consent: {
            terms: true,
            privacy: true,
            membership: true,
            consented_at: consentedAt,
            document_version: "2027-01-01",
          },
        },
      });

      if (createError || !created.user) {
        console.error("member-auth signup createUser:", createError?.message ?? "user not returned");
        const message = createError?.message ?? "";
        if (/already|registered|exists|duplicate/i.test(message)) {
          return respond({ error: "이미 가입된 휴대폰 번호입니다. 로그인해 주세요." }, 409);
        }
        return respond({ error: "회원가입 정보를 저장하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 400);
      }

      const { error: profileError } = await admin.from("profiles").upsert(
        { id: created.user.id, phone },
        { onConflict: "id" },
      );

      if (profileError) {
        console.error("member-auth profile upsert:", {
          message: profileError.message,
          code: profileError.code,
          details: profileError.details,
          hint: profileError.hint,
        });
        await admin.auth.admin.deleteUser(created.user.id);
        return respond({
          error: "회원 정보 저장 실패: " + profileError.message,
          error_code: profileError.code ?? "",
          error_hint: profileError.hint ?? "",
        }, 500);
      }

      const { error: consentError } = await admin.from("member_consent_records").insert({
        user_id: created.user.id,
        terms_agreed: true,
        privacy_agreed: true,
        membership_notice_confirmed: true,
        document_version: "2027-01-01",
        consented_at: consentedAt,
      });
      if (consentError) {
        console.error("member-auth consent record insert:", consentError.message);
        await admin.auth.admin.deleteUser(created.user.id);
        return respond({ error: "회원 동의 기록 저장에 실패해 가입을 완료하지 못했습니다. 다시 시도해 주세요." }, 500);
      }
    }

    let { data: signedIn, error: signInError } = await publicClient.auth.signInWithPassword({
      phone,
      password,
    });

    if (signInError || !signedIn.session || !signedIn.user) {
      console.error("member-auth signInWithPassword:", signInError?.message ?? "session not returned");
      if (action === "signup") {
        return respond({ error: "가입은 처리됐지만 로그인 세션 생성에 실패했습니다. 같은 번호로 로그인해 주세요." }, 500);
      }
      return respond({ error: "휴대폰 번호 또는 비밀번호가 올바르지 않습니다." }, 401);
    }

    const configuredAdminPhone = normalizePhone(Deno.env.get("GOLD_ADMIN_PHONE"));
    if (configuredAdminPhone && configuredAdminPhone === phone &&
        signedIn.user.app_metadata?.role !== "admin") {
      // Never grant administrator privileges during a public login. The role
      // must already have been assigned through a trusted server-side setup.
      return respond({ error: "관리자 권한이 지정되지 않은 계정입니다. 운영자에게 문의해 주세요." }, 403);
    }
    // A successful normal login cancels the pending request.
    // Explicitly write null because omitting a key may leave it in app_metadata.
    if (action === "login" && signedIn.user.app_metadata?.password_reset_requested_at) {
      const clearedAppMetadata = {
        ...(signedIn.user.app_metadata ?? {}),
        password_reset_requested_at: null,
      };
      const { data: clearedUser, error: clearResetError } =
        await admin.auth.admin.updateUserById(signedIn.user.id, {
          app_metadata: clearedAppMetadata,
        });
      if (clearResetError) {
        console.error("member-auth clear password reset request:", clearResetError.message);
        return respond({
          error: "로그인은 성공했지만 비밀번호 분실 신청 취소에 실패했습니다. 운영자에게 알려 주세요.",
        }, 500);
      }
      signedIn.user.app_metadata = clearedUser.user?.app_metadata ?? clearedAppMetadata;
    }

    const { error: profileSyncError } = await admin.from("profiles").upsert(
      { id: signedIn.user.id, phone },
      { onConflict: "id" },
    );
    if (profileSyncError) {
      console.error("member-auth profile sync:", profileSyncError.message);
      return respond({ error: "로그인 회원정보 동기화에 실패했습니다. 운영자에게 문의해 주세요." }, 500);
    }

    const { data: latestBeforeSession, error: latestBeforeSessionError } = await admin.auth.admin.getUserById(signedIn.user.id);
    if (latestBeforeSessionError || !latestBeforeSession?.user) return respond({ error: "로그인 보안 정보를 저장하지 못했습니다. 다시 로그인해 주세요." }, 500);
    // Only ordinary members rotate the single active-session ID. Admin logins
    // intentionally do not invalidate sessions opened on other devices.
    if (latestBeforeSession.user.app_metadata?.role !== "admin") {
      const activeSessionId = crypto.randomUUID();
      const { error: sessionSaveError } = await admin.auth.admin.updateUserById(signedIn.user.id, {
        app_metadata: { ...(latestBeforeSession.user.app_metadata ?? {}), gold_active_session_id: activeSessionId },
      });
      if (sessionSaveError) {
        console.error("member-auth active session update:", sessionSaveError.message);
        return respond({ error: "로그인 보안 정보를 저장하지 못했습니다. 다시 로그인해 주세요." }, 500);
      }
    }
    const sessionRefresh = await publicClient.auth.signInWithPassword({ phone, password });
    if (sessionRefresh.error || !sessionRefresh.data.session || !sessionRefresh.data.user) {
      return respond({ error: "보안 로그인 세션 발급에 실패했습니다. 다시 로그인해 주세요." }, 500);
    }
    signedIn = sessionRefresh.data;

    const isConfiguredAdmin = normalizePhone(Deno.env.get("GOLD_ADMIN_PHONE")) === phone;
    const returnedAppMetadata = isConfiguredAdmin
      ? { ...(signedIn.user.app_metadata ?? {}), role: "admin" }
      : (signedIn.user.app_metadata ?? {});

    return respond({
      success: true,
      access_token: signedIn.session.access_token,
      refresh_token: signedIn.session.refresh_token,
      user: {
        id: signedIn.user.id,
        phone: signedIn.user.phone,
        user_metadata: signedIn.user.user_metadata,
        app_metadata: returnedAppMetadata,
      },
    });
  } catch (error) {
    console.error("member-auth unexpected error:", error);
    return respond({ error: "회원 인증 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요." }, 500);
  }
});
