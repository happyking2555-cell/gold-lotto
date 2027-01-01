import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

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
    const claims = JSON.parse(atob(payload));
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
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ error: "허용되지 않은 요청입니다." }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ??
      (() => { try { return JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}").default ?? ""; } catch { return ""; } })();
    const authorization = req.headers.get("Authorization") ?? "";
    const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!url || !anonKey || !accessToken) return reply({ error: "로그인 세션을 확인해 주세요." }, 401);
    const publicClient = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await publicClient.auth.getUser(accessToken);
    if (authError || !authData.user || authData.user.app_metadata?.role !== "admin") {
      return reply({ error: "관리자 권한이 없습니다." }, 403);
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
    if (!url || !serviceKey) return reply({ error: "서버 설정을 확인해 주세요." }, 500);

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
    if (latestAuthError || !presentedSessionId || !currentSessionId || presentedSessionId !== currentSessionId) {
      return reply({ error: "다른 기기에서 로그인했거나 세션이 만료되었습니다. 다시 로그인해 주세요." }, 409);
    }

    if (action === "list") {
      const { users: authUsers, error: authUsersError } = await listAllAuthUsers(admin);
      if (authUsersError) { console.error("member-admin listUsers:", authUsersError); return reply({ error: "회원 신청 정보를 불러오지 못했습니다: " + authUsersError.message, code: authUsersError.code ?? null }, 500); }
      const users = (authUsers ?? []).filter((u: any) => !!u.phone);
      const ids = users.map((u: any) => u.id);
      let subscriptions: any[] = [];
      if (ids.length) {
        const { data, error } = await admin.from("member_subscriptions")
          .select("user_id,tier,starts_at,expires_at").in("user_id", ids);
        if (error) { console.error("member-admin subscriptions:", error); return reply({ error: "회원 이용권 정보를 불러오지 못했습니다: " + error.message, code: error.code ?? null }, 500); }
        subscriptions = data ?? [];
      }
      const byId = new Map(subscriptions.map((s: any) => [s.user_id, s]));
      const members = [];
      for (const authUser of users) {
        const subscription = byId.get(authUser.id) ?? null;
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
        members.push({
          user_id: authUser.id, phone: authUser.phone ?? "", subscription,
          requested_tier: request?.tier ?? authUser?.user_metadata?.requested_tier ?? "",
          requested_period: request?.period ?? authUser?.user_metadata?.requested_period ?? "",
          created_at: authUser.created_at ?? null,
          payment_completed: !!authUser?.user_metadata?.payment_completed,
          depositor_name: authUser?.user_metadata?.depositor_name ?? "",
          renewal_requested: !!authUser?.user_metadata?.renewal_requested,
          member_plan_status: status,
          change_used: !!authUser?.app_metadata?.member_plan_change_used,
          password_reset_requested_at: authUser?.app_metadata?.password_reset_requested_at ?? null,
        });
      }
      return reply({ members });
    }

    if (action === "suspend" || action === "restore") {
      const phone = normalizePhone(body?.phone);
      if (!phone) return reply({ error: "휴대폰 번호를 확인해 주세요." }, 400);
      const { users: authUsers, error: usersError } = await listAllAuthUsers(admin);
      if (usersError) return reply({ error: "회원 목록을 조회하지 못했습니다." }, 500);
      const target: any = (authUsers ?? []).find((u: any) => normalizePhone(u.phone) === phone);
      if (!target) return reply({ error: "해당 회원을 찾지 못했습니다." }, 404);
      if (isAdminAccount(target)) return reply({ error: "관리자 계정은 회원 정지·복구 대상이 아닙니다." }, 403);
      const nextStatus = action === "suspend" ? "suspended" : (target.app_metadata?.member_plan_activated ? "approved" : "pending");
      const { error } = await admin.auth.admin.updateUserById(target.id, {
        app_metadata: { ...(target.app_metadata ?? {}), member_plan_status: nextStatus },
      });
      if (error) return reply({ error: "회원 상태 변경에 실패했습니다." }, 500);
      return reply({ success: true, phone, status: nextStatus });
    }

    if (action === "issue_temp_password") {
      const phone = normalizePhone(body?.phone);
      if (!phone) return reply({ error: "휴대폰 번호를 확인해 주세요." }, 400);
      const { users: authUsers, error: usersError } = await listAllAuthUsers(admin);
      if (usersError) return reply({ error: "회원 목록을 조회하지 못했습니다." }, 500);
      const target: any = (authUsers.users ?? []).find((u: any) => normalizePhone(u.phone) === phone);
      if (!target) return reply({ error: "해당 회원을 찾지 못했습니다." }, 404);
      if (isAdminAccount(target)) return reply({ error: "관리자 계정에는 회원용 임시 비밀번호를 발급할 수 없습니다." }, 403);
      if (!target.app_metadata?.password_reset_requested_at) return reply({ error: "비밀번호 분실 신청이 없습니다." }, 409);
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
      const random = new Uint8Array(14); crypto.getRandomValues(random);
      const temporaryPassword = Array.from(random, value => alphabet[value % alphabet.length]).join("");
      const { error } = await admin.auth.admin.updateUserById(target.id, {
        password: temporaryPassword,
        app_metadata: { ...(target.app_metadata ?? {}), password_reset_requested_at: null, must_change_password: true },
      });
      if (error) return reply({ error: "임시 비밀번호 발급에 실패했습니다." }, 500);
      return reply({ success: true, phone, temporary_password: temporaryPassword });
    }
    if (action === "delete") {
      const phone = normalizePhone(body?.phone);
      if (!phone) return reply({ error: "휴대폰 번호를 확인해 주세요." }, 400);
      const { users: authUsers, error: usersError } = await listAllAuthUsers(admin);
      if (usersError) return reply({ error: "회원 목록을 조회하지 못했습니다: " + usersError.message }, 500);
      const target: any = (authUsers.users ?? []).find((u: any) => normalizePhone(u.phone) === phone);
      if (!target) return reply({ error: "해당 회원을 찾지 못했습니다." }, 404);
      if (isAdminAccount(target)) return reply({ error: "관리자 계정은 삭제할 수 없습니다." }, 403);

      // Preserve Central records: do not partially delete a member before auth.users
      // rejects deletion through the central_generated_batches ON DELETE RESTRICT FK.
      const { count: centralCount, error: centralCountError } = await admin
        .from("central_generated_batches").select("id", { count: "exact", head: true })
        .eq("user_id", target.id);
      if (centralCountError) {
        console.error("member-admin central records check:", centralCountError);
        return reply({ error: "중앙 저장 자료를 확인하지 못해 회원 삭제를 중단했습니다." }, 500);
      }
      if ((centralCount ?? 0) > 0) {
        return reply({ error: "중앙 공간에 저장된 조합이 있어 회원 계정을 삭제할 수 없습니다. 중앙 저장 자료를 먼저 확인해 주세요." }, 409);
      }

      const { error: subscriptionDeleteError } = await admin
        .from("member_subscriptions").delete().eq("user_id", target.id);
      if (subscriptionDeleteError) {
        console.error("member-admin delete subscription:", subscriptionDeleteError);
        return reply({ error: "회원 이용권 정보를 삭제하지 못했습니다: " + subscriptionDeleteError.message, code: subscriptionDeleteError.code ?? null }, 500);
      }
      const { error: deleteError } = await admin.auth.admin.deleteUser(target.id);
      if (deleteError) {
        console.error("member-admin delete user:", deleteError);
        return reply({ error: "회원 계정 삭제에 실패했습니다: " + deleteError.message }, 500);
      }
      return reply({ success: true, phone, status: "deleted" });
    }

    if (action === "assign") {
      const phone = normalizePhone(body?.phone);
      const tier = body?.tier;
      const period = body?.period;
      const durations: Record<string, number> = {
        east_month: 1,
        west_month: 1,
        south_month: 1,
        north_month: 1,
      };
      if (!phone) return reply({ error: "휴대폰 번호를 확인해 주세요." }, 400);
      if (!["east", "west", "south", "north"].includes(tier)) return reply({ error: "회원 구역을 선택해 주세요." }, 400);
      if (!Object.prototype.hasOwnProperty.call(durations, period) || period !== tier + "_month") {
        return reply({ error: "동구·서구·남구·북구 월간 이용권만 승인할 수 있습니다." }, 400);
      }

      const { users: authUsers, error: usersError } = await listAllAuthUsers(admin);
      if (usersError) return reply({ error: "회원 목록을 조회하지 못했습니다." }, 500);
      const profile: any = (authUsers.users ?? []).find((u: any) => normalizePhone(u.phone) === phone);
      if (!profile) return reply({ error: "해당 번호로 가입한 회원을 찾지 못했습니다." }, 404);
      if (isAdminAccount(profile)) return reply({ error: "관리자 계정에는 회원권을 배정할 수 없습니다." }, 403);

      const { data: authRecord, error: authRecordError } = await admin.auth.admin.getUserById(profile.id);
      if (authRecordError || !authRecord?.user) return reply({ error: "회원의 신청 정보를 확인하지 못했습니다." }, 500);
      const paymentMeta = authRecord.user.user_metadata ?? {};
      const paymentSubmittedAt = paymentMeta.payment_submitted_at ? new Date(paymentMeta.payment_submitted_at) : null;
      if (paymentMeta.payment_completed !== true || !String(paymentMeta.depositor_name ?? "").trim() ||
          !paymentSubmittedAt || Number.isNaN(paymentSubmittedAt.getTime())) {
        return reply({ error: "회원의 이체 완료 신청이 없습니다. 입금자명과 이체 완료 접수를 먼저 확인해 주세요." }, 409);
      }

      const now = new Date();
      const { data: existing, error: existingError } = await admin
        .from("member_subscriptions").select("starts_at,expires_at,updated_at")
        .eq("user_id", profile.id).maybeSingle();
      if (existingError) return reply({ error: "기존 이용권을 확인하지 못했습니다." }, 500);
      if (existing?.updated_at && paymentSubmittedAt <= new Date(existing.updated_at)) {
        return reply({ error: "최근 이용권 승인 이후 새 이체 완료 신청이 없습니다. 회원의 새 입금 접수를 확인해 주세요." }, 409);
      }

      const storedExpiry = existing?.expires_at ? new Date(existing.expires_at) : now;
      const storedExpiryKst = new Date(storedExpiry.getTime() + 9 * 60 * 60 * 1000);
      const oldExpiry = existing?.expires_at
        ? new Date(Date.UTC(
            storedExpiryKst.getUTCFullYear(),
            storedExpiryKst.getUTCMonth(),
            storedExpiryKst.getUTCDate(),
            0, 0, 0, 0
          ) - 9 * 60 * 60 * 1000)
        : now;
      const extendingActivePeriod = !!existing?.expires_at && oldExpiry > now;
      const startsAt = extendingActivePeriod && existing?.starts_at ? new Date(existing.starts_at) : now;
      const months = durations[period];
      // 만료일 당일 00:00(KST)부터 이용을 차단합니다.
      const baseDate = extendingActivePeriod ? oldExpiry : now;
      // 서비스 기준 시간대는 한국(KST, UTC+9)입니다.
      const kstBaseDate = new Date(baseDate.getTime() + 9 * 60 * 60 * 1000);
      const targetMonth = new Date(Date.UTC(kstBaseDate.getUTCFullYear(), kstBaseDate.getUTCMonth() + months, 1));
      const lastDay = new Date(Date.UTC(targetMonth.getUTCFullYear(), targetMonth.getUTCMonth() + 1, 0)).getUTCDate();
      const expiresAt = new Date(Date.UTC(
        targetMonth.getUTCFullYear(),
        targetMonth.getUTCMonth(),
        Math.min(kstBaseDate.getUTCDate(), lastDay),
        0, 0, 0, 0
      ) - 9 * 60 * 60 * 1000);

      const { error: saveError } = await admin.from("member_subscriptions").upsert({
        user_id: profile.id,
        tier,
        starts_at: startsAt.toISOString(),
        expires_at: expiresAt.toISOString(),
        updated_by: null,
        updated_at: now.toISOString(),
      }, { onConflict: "user_id" });
      if (saveError) return reply({ error: "회원 등급 저장에 실패했습니다." }, 500);
      const { error: metadataError } = await admin.auth.admin.updateUserById(profile.id, {
        app_metadata: {
          ...(authRecord.user.app_metadata ?? {}),
          member_plan_activated: true,
          member_plan_status: "approved",
          member_plan_request: { tier, period },
        },
        user_metadata: {
          ...(authRecord.user.user_metadata ?? {}),
          requested_tier: tier,
          requested_period: period,
          payment_completed: false,
          renewal_requested: false,
          renewal_requested_at: null,
        },
      });
      if (metadataError) return reply({ error: "이용권은 저장됐지만 회원 상태 갱신에 실패했습니다. 운영자 확인이 필요합니다." }, 500);

      return reply({ success: true, phone, tier, starts_at: startsAt.toISOString(), expires_at: expiresAt.toISOString() });
    }

    return reply({ error: "요청을 확인해 주세요." }, 400);
  } catch (error) {
    console.error("member-admin error:", error);
    return reply({ error: "회원관리 처리 중 오류가 발생했습니다: " + (error instanceof Error ? error.message : String(error)) }, 500);
  }
});
