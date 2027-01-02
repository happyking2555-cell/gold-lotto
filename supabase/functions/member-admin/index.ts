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

function constantTimeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return difference === 0;
}

function normalizePhone(value: unknown) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (/^010\d{8}$/.test(digits)) return `+82${digits.slice(1)}`;
  if (/^82\d{9,10}$/.test(digits)) return `+${digits}`;
  return "";
}

function isAdminAccount(user: any): boolean {
  return user?.app_metadata?.role === "admin";
}

function tokenSessionId(token: string): string {
  try {
    const payload = token.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
    const claims = JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "=")));
    return String(claims.app_metadata?.gold_active_session_id ?? "");
  } catch { return ""; }
}

async function listAllAuthUsers(admin: any) {
  const users: any[] = [];
  const perPage = 500;
  for (let page = 1; page <= 100; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) return { users: null, error };
    const batch = data?.users ?? [];
    users.push(...batch);
    if (batch.length < perPage) return { users, error: null };
  }
  return { users, error: new Error("회원 목록이 50,000명을 초과하여 조회를 중단했습니다.") };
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
    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ??
      (() => { try { return JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}").default ?? ""; } catch { return ""; } })();
    const authorization = req.headers.get("Authorization") ?? "";
    const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!url || !anonKey || !accessToken) return respond({ error: "로그인 세션을 확인해 주세요." }, 401);
    const publicClient = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await publicClient.auth.getUser(accessToken);
    if (authError || !authData.user || authData.user.app_metadata?.role !== "admin") {
      return respond({ error: "관리자 권한이 없습니다." }, 403);
    }
    const body = await req.json();
    const action = body?.action;
    let serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!serviceKey) {
      try {
        const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
        serviceKey = secretKeys.default ?? "";
      } catch {
        serviceKey = "";
      }
    }
    if (!url || !serviceKey) return respond({ error: "서버 설정을 확인해 주세요." }, 500);

    // Supabase sb_secret keys are not JWTs. Send the service key as apikey
    // only, matching the working member-auth function.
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
    // Enforce the one-active-device rule for every administrative operation.
    const presentedSessionId = tokenSessionId(accessToken);
    const { data: latestAuth, error: latestAuthError } = await admin.auth.admin.getUserById(authData.user.id);
    const currentSessionId = String(latestAuth?.user?.app_metadata?.gold_active_session_id ?? "");
    if (latestAuthError || !latestAuth?.user || latestAuth.user.app_metadata?.role !== "admin") {
      return respond({ error: "현재 관리자 권한이 없습니다." }, 403);
    }
    if (!presentedSessionId || !currentSessionId || presentedSessionId !== currentSessionId) {
      return respond({ error: "다른 기기에서 로그인했거나 세션이 만료되었습니다. 다시 로그인해 주세요." }, 409);
    }
    if (latestAuth.user.app_metadata?.must_change_password === true) {
      return respond({ error: "임시 비밀번호를 변경한 뒤 관리자 기능을 이용해 주세요." }, 403);
    }

    try {
      const rate = await checkRateLimit(admin, serviceKey, "member-admin-" + String(action), authData.user.id, action === "list" ? 20 : 30, 60);
      if (!rate.allowed) return respond({ error: "관리자 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.", retry_after_seconds: rate.retryAfterSeconds }, 429);
    } catch (error) {
      console.error("member-admin rate limit:", error);
      return respond({ error: "요청 제한 서비스를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 503);
    }

    if (action === "list") {
      const { users: authUsers, error: authUsersError } = await listAllAuthUsers(admin);
      if (authUsersError) { console.error("member-admin listUsers:", authUsersError); return respond({ error: "회원 신청 정보를 불러오지 못했습니다: " + authUsersError.message, code: authUsersError.code ?? null }, 500); }
      const users = (authUsers ?? []).filter((u: any) => !!u.phone);
      const ids = users.map((u: any) => u.id);
      let subscriptions: any[] = [];
      const paymentSummaries: any[] = [];
      for (let offset = 0; offset < ids.length; offset += 500) {
        const batchIds = ids.slice(offset, offset + 500);
        const { data: subscriptionRows, error: subscriptionError } = await admin.from("member_subscriptions")
          .select("user_id,tier,starts_at,expires_at,updated_at,next_tier,next_starts_at,next_expires_at")
          .in("user_id", batchIds);
        if (subscriptionError) {
          console.error("member-admin subscriptions:", subscriptionError);
          return respond({ error: "회원 이용권 정보를 불러오지 못했습니다: " + subscriptionError.message, code: subscriptionError.code ?? null }, 500);
        }
        subscriptions.push(...(subscriptionRows ?? []));
        const { data: paymentRows, error: paymentSummaryError } = await admin.rpc("get_member_payment_summary", { p_user_ids: batchIds });
        if (paymentSummaryError) {
          console.error("member-admin payment summary:", paymentSummaryError);
          return respond({ error: "회원 입금 신청 및 잔액을 불러오지 못했습니다: " + paymentSummaryError.message }, 500);
        }
        paymentSummaries.push(...(paymentRows ?? []));
      }
      const byId = new Map(subscriptions.map((s: any) => [s.user_id, s]));
      const paymentById = new Map(paymentSummaries.map((p: any) => [p.user_id, p]));
      const members = [];
      for (const authUser of users) {
        const subscription = byId.get(authUser.id) ?? null;
        if (subscription?.next_tier && subscription?.next_starts_at &&
            new Date(subscription.next_starts_at).getTime() <= Date.now()) {
          const { error: promoteError } = await admin.from("member_subscriptions").update({
            tier: subscription.next_tier, starts_at: subscription.next_starts_at,
            expires_at: subscription.next_expires_at, next_tier: null,
            next_starts_at: null, next_expires_at: null, updated_at: new Date().toISOString(),
          }).eq("user_id", authUser.id);
          if (!promoteError) {
            subscription.tier = subscription.next_tier;
            subscription.starts_at = subscription.next_starts_at;
            subscription.expires_at = subscription.next_expires_at;
            subscription.next_tier = null;
            subscription.next_starts_at = null;
            subscription.next_expires_at = null;
          } else console.error("member-admin promote scheduled tier:", authUser.id, promoteError.message);
        }
        const currentStatus = authUser?.app_metadata?.member_plan_status ?? "pending";
        const expiryMs = subscription?.expires_at ? new Date(subscription.expires_at).getTime() : 0;
        let status = currentStatus;
        if (!isAdminAccount(authUser) && currentStatus === "approved" && expiryMs > 0 && expiryMs <= Date.now()) {
          status = "retained";
          const { error: retainError } = await admin.auth.admin.updateUserById(authUser.id, {
            app_metadata: { ...(authUser.app_metadata ?? {}), member_plan_status: "retained" },
          });
          if (retainError) { console.error("member-admin retain expired member:", authUser.id, retainError.message); status = currentStatus; }
        }
        const request = authUser?.app_metadata?.member_plan_request;
        const payment = paymentById.get(authUser.id) ?? null;
        const paymentPending = payment?.payment_status === "pending";
        members.push({
          user_id: authUser.id, phone: authUser.phone ?? "", subscription,
          requested_tier: payment?.requested_tier ?? request?.tier ?? authUser?.user_metadata?.requested_tier ?? subscription?.tier ?? "",
          requested_period: payment?.requested_period ?? request?.period ?? authUser?.user_metadata?.requested_period ?? "",
          created_at: authUser.created_at ?? null,
          payment_completed: paymentPending,
          depositor_name: payment?.depositor_name ?? "",
          renewal_requested: paymentPending,
          payment_request_id: payment?.request_id ?? null,
          payment_status: payment?.payment_status ?? null,
          declared_amount: payment?.declared_amount ?? null,
          verified_amount: payment?.verified_amount ?? null,
          credit_balance: Number(payment?.credit_balance ?? 0),
          member_plan_status: status,
          change_used: !!authUser?.app_metadata?.member_plan_change_used,
          password_reset_requested_at: authUser?.app_metadata?.password_reset_requested_at ?? null,
        });
      }
      return respond({ members });
    }

    if (action === "suspend" || action === "restore") {
      const phone = normalizePhone(body?.phone);
      if (!phone) return respond({ error: "휴대폰 번호를 확인해 주세요." }, 400);
      const { users: authUsers, error: usersError } = await listAllAuthUsers(admin);
      if (usersError) return respond({ error: "회원 목록을 조회하지 못했습니다." }, 500);
      const target: any = (authUsers ?? []).find((u: any) => normalizePhone(u.phone) === phone);
      if (!target) return respond({ error: "해당 회원을 찾지 못했습니다." }, 404);
      if (isAdminAccount(target)) return respond({ error: "관리자 계정은 회원 정지·복구 대상이 아닙니다." }, 403);
      const nextStatus = action === "suspend" ? "suspended" : (target.app_metadata?.member_plan_activated ? "approved" : "pending");
      const { error } = await admin.auth.admin.updateUserById(target.id, {
        app_metadata: { ...(target.app_metadata ?? {}), member_plan_status: nextStatus },
      });
      if (error) return respond({ error: "회원 상태 변경에 실패했습니다." }, 500);
      return respond({ success: true, phone, status: nextStatus });
    }

    if (action === "issue_temp_password") {
      const phone = normalizePhone(body?.phone);
      if (!phone) return respond({ error: "휴대폰 번호를 확인해 주세요." }, 400);
      const { users: authUsers, error: usersError } = await listAllAuthUsers(admin);
      if (usersError) return respond({ error: "회원 목록을 조회하지 못했습니다." }, 500);
      const target: any = (authUsers ?? []).find((u: any) => normalizePhone(u.phone) === phone);
      if (!target) return respond({ error: "해당 회원을 찾지 못했습니다." }, 404);
      if (isAdminAccount(target)) return respond({ error: "관리자 계정에는 회원용 임시 비밀번호를 발급할 수 없습니다." }, 403);
      if (!target.app_metadata?.password_reset_requested_at) return respond({ error: "비밀번호 분실 신청이 없습니다." }, 409);
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
      const random = new Uint8Array(14); crypto.getRandomValues(random);
      const temporaryPassword = Array.from(random, value => alphabet[value % alphabet.length]).join("");
      const { error } = await admin.auth.admin.updateUserById(target.id, {
        password: temporaryPassword,
        app_metadata: {
          ...(target.app_metadata ?? {}),
          password_reset_requested_at: null,
          must_change_password: true,
          // Invalidate every session issued before the temporary password.
          gold_active_session_id: crypto.randomUUID(),
        },
      });
      if (error) return respond({ error: "임시 비밀번호 발급에 실패했습니다." }, 500);
      return respond({ success: true, phone, temporary_password: temporaryPassword });
    }
    if (action === "delete") {
      const phone = normalizePhone(body?.phone);
      if (!phone) return respond({ error: "휴대폰 번호를 확인해 주세요." }, 400);
      const { users: authUsers, error: usersError } = await listAllAuthUsers(admin);
      if (usersError) return respond({ error: "회원 목록을 조회하지 못했습니다: " + usersError.message }, 500);
      const target: any = (authUsers ?? []).find((u: any) => normalizePhone(u.phone) === phone);
      if (!target) return respond({ error: "해당 회원을 찾지 못했습니다." }, 404);
      if (isAdminAccount(target)) return respond({ error: "관리자 계정은 삭제할 수 없습니다." }, 403);

      // The auth.users foreign keys for profiles, subscriptions, consent records,
      // and Central batches are configured to cascade. Delete the Auth user once
      // so the database removes dependent member data in the same DB transaction.
      // Payment ledger rows intentionally retain their transaction evidence with
      // user_id set to NULL by their existing foreign-key policy.
      const { error: deleteError } = await admin.auth.admin.deleteUser(target.id);
      if (deleteError) {
        console.error("member-admin delete user:", deleteError);
        return respond({ error: "회원 계정 삭제에 실패했습니다: " + deleteError.message }, 500);
      }
      return respond({ success: true, phone, status: "deleted" });
    }

    if (action === "assign") {
      const phone = normalizePhone(body?.phone);
      let requestId = String(body?.request_id ?? "");
      const requestedTier = String(body?.tier ?? "");
      const requestedPeriod = String(body?.period ?? "");
      const verifiedAmount = Number(body?.verified_amount);
      if (!phone) return respond({ error: "휴대폰 번호를 확인해 주세요." }, 400);
      if (!Number.isSafeInteger(verifiedAmount) || verifiedAmount <= 0 || verifiedAmount > 100000000) {
        return respond({ error: "은행에서 확인한 실제 입금액을 원 단위 숫자로 입력해 주세요." }, 400);
      }

      const { users: authUsers, error: usersError } = await listAllAuthUsers(admin);
      if (usersError) return respond({ error: "회원 목록을 조회하지 못했습니다." }, 500);
      const profile: any = (authUsers ?? []).find((u: any) => normalizePhone(u.phone) === phone);
      if (!profile) return respond({ error: "해당 번호로 가입한 회원을 찾지 못했습니다." }, 404);
      if (isAdminAccount(profile)) return respond({ error: "관리자 계정에는 회원권을 배정할 수 없습니다." }, 403);
      if (!requestId) {
        const { data: pendingRequest, error: pendingRequestError } = await admin.from("member_payment_requests")
          .select("id,requested_tier,requested_period").eq("user_id", profile.id).eq("status", "pending")
          .order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (pendingRequestError) return respond({ error: "회원의 입금 신청을 확인하지 못했습니다." }, 500);
        if (!pendingRequest) return respond({ error: "회원이 제출한 입금 신청이 없습니다." }, 409);
        if ((requestedTier && requestedTier !== pendingRequest.requested_tier) ||
            (requestedPeriod && requestedPeriod !== pendingRequest.requested_period)) {
          return respond({ error: "회원이 신청한 회원권과 관리자가 선택한 회원권이 다릅니다. 회원 신청 등급을 기준으로 승인해 주세요." }, 409);
        }
        requestId = pendingRequest.id;
      }

      const { data: applied, error: applyError } = await admin.rpc("admin_apply_member_payment", {
        p_user_id: profile.id,
        p_request_id: requestId,
        p_verified_amount: verifiedAmount,
        p_admin_id: authData.user.id,
      });
      if (applyError) {
        console.error("member-admin apply payment:", applyError);
        return respond({ error: "입금 확인 및 잔액 적용에 실패했습니다: " + applyError.message, code: applyError.code ?? null }, 409);
      }

      const { data: authRecord, error: authRecordError } = await admin.auth.admin.getUserById(profile.id);
      if (authRecordError || !authRecord?.user) {
        return respond({ error: "입금은 기록됐지만 회원 상태를 확인하지 못했습니다. 운영자 확인이 필요합니다." }, 500);
      }

      if (Number(applied?.applied_months ?? 0) > 0) {
        const { error: metadataError } = await admin.auth.admin.updateUserById(profile.id, {
          app_metadata: {
            ...(authRecord.user.app_metadata ?? {}),
            member_plan_activated: true,
            member_plan_status: "approved",
            member_plan_request: {
              tier: applied.requested_tier,
              period: applied.requested_tier + "_month",
            },
          },
          user_metadata: {
            ...(authRecord.user.user_metadata ?? {}),
            requested_tier: applied.requested_tier,
            requested_period: applied.requested_tier + "_month",
            payment_completed: false,
            depositor_name: "",
            payment_submitted_at: null,
            renewal_requested: false,
            renewal_requested_at: null,
          },
        });
        if (metadataError) {
          return respond({ error: "입금과 이용권은 반영됐지만 회원 상태 갱신에 실패했습니다. 운영자 확인이 필요합니다." }, 500);
        }
      } else {
        const { data: currentSubscription } = await admin.from("member_subscriptions")
          .select("expires_at").eq("user_id", profile.id).maybeSingle();
        const stillActive = currentSubscription?.expires_at &&
          new Date(currentSubscription.expires_at).getTime() > Date.now();
        const currentStatus = authRecord.user.app_metadata?.member_plan_status ?? "pending";
        const nextStatus = currentStatus === "suspended"
          ? "suspended"
          : stillActive
            ? currentStatus
            : currentSubscription?.expires_at ? "retained" : "pending";
        const { error: statusError } = await admin.auth.admin.updateUserById(profile.id, {
          app_metadata: { ...(authRecord.user.app_metadata ?? {}), member_plan_status: nextStatus },
          user_metadata: {
            ...(authRecord.user.user_metadata ?? {}),
            payment_completed: false,
            depositor_name: "",
            payment_submitted_at: null,
            renewal_requested: false,
            renewal_requested_at: null,
          },
        });
        if (statusError) console.error("member-admin insufficient payment status:", statusError.message);
      }

      return respond({
        success: true,
        phone,
        tier: applied?.requested_tier ?? "",
        applied_months: Number(applied?.applied_months ?? 0),
        credit_balance: Number(applied?.credit_balance ?? 0),
        insufficient: !!applied?.insufficient,
        shortfall: Number(applied?.shortfall ?? 0),
        starts_at: applied?.starts_at ?? null,
        expires_at: applied?.expires_at ?? null,
        scheduled_tier_change: !!applied?.scheduled_tier_change,
      });
    }

    return respond({ error: "요청을 확인해 주세요." }, 400);
  } catch (error) {
    console.error("member-admin error:", error);
    return respond({ error: "회원관리 처리 중 오류가 발생했습니다: " + (error instanceof Error ? error.message : String(error)) }, 500);
  }
});
