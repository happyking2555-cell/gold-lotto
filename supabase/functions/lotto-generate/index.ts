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
const ranges = [[1, 9], [10, 19], [20, 29], [30, 39], [40, 45]];

function tokenSessionId(token: string): string {
  try {
    const payload = token.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/") ?? "";
    const claims = JSON.parse(atob(payload));
    return String(claims.app_metadata?.gold_active_session_id ?? "");
  } catch { return ""; }
}
function shuffled<T>(values: T[]): T[] {
  const result = [...values];
  const random = new Uint32Array(1);
  for (let i = result.length - 1; i > 0; i--) {
    crypto.getRandomValues(random);
    const j = random[0] % (i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
function validDraws(value: unknown): Array<{ round: number; nums: number[] }> {
  if (!Array.isArray(value) || value.length > 200) throw new Error("분석 회차 자료가 올바르지 않습니다.");
  return value.map((row: any) => {
    const round = Number(row?.round);
    const nums = row?.nums;
    if (!Number.isInteger(round) || round < 1 || !Array.isArray(nums) || nums.length !== 6 ||
        nums.some((n: unknown) => !Number.isInteger(n) || Number(n) < 1 || Number(n) > 45) ||
        new Set(nums).size !== 6) throw new Error("당첨번호 자료를 확인해 주세요.");
    return { round, nums: nums.map(Number).sort((a: number, b: number) => a - b) };
  }).sort((a, b) => b.round - a.round);
}
function numberArray(value: unknown, maxLength: number, min: number, max: number, label: string): number[] {
  if (!Array.isArray(value) || value.length > maxLength ||
      value.some((n) => !Number.isInteger(n) || Number(n) < min || Number(n) > max) ||
      new Set(value).size !== value.length) throw new Error(label + " 설정을 확인해 주세요.");
  return value.map(Number);
}
function generateStandard(options: any, draws: Array<{ round: number; nums: number[] }>, count: number) {
  const fixed = numberArray(options.fixed ?? [], 6, 1, 45, "고정수");
  const excluded = numberArray(options.excluded ?? [], 45, 1, 45, "제외수");
  if (fixed.some((n) => excluded.includes(n))) throw new Error("고정수와 제외수가 겹칩니다.");
  if (fixed.length > 6) throw new Error("고정수는 최대 6개까지 선택할 수 있습니다.");
  const code = String(options.distCode ?? "").replace(/\s/g, "");
  const counts = code ? Array.from(code, (ch) => Number(ch)) : null;
  if (code && (!/^\d{5}$/.test(code) || counts!.some((n) => n < 0 || n > 6) ||
      counts!.reduce((a, b) => a + b, 0) !== 6)) throw new Error("분포 코드는 숫자 5자리, 합계 6으로 입력하세요.");
  const carry = options.carryCount === "" || options.carryCount == null ? null : Number(options.carryCount);
  const pairEnd = options.pairEnd === "" || options.pairEnd == null ? null : Number(options.pairEnd);
  const pairEnd2 = options.pairEnd2 === "" || options.pairEnd2 == null ? null : Number(options.pairEnd2);
  const singleEnd = options.singleEnd === "" || options.singleEnd == null ? null : Number(options.singleEnd);
  const plusDiffs = numberArray(options.plusDiffs ?? [], 3, 1, 13, "더하기");
  if (carry !== null && (!Number.isInteger(carry) || carry < 0 || carry > 3)) throw new Error("이월수 설정을 확인해 주세요.");
  for (const end of [pairEnd, pairEnd2, singleEnd]) {
    if (end !== null && (!Number.isInteger(end) || end < 0 || end > 9)) throw new Error("끝수 설정을 확인해 주세요.");
  }
  const previous = draws[0]?.nums ?? [];
  if (carry !== null && !draws.length) throw new Error("이월수를 선택하려면 최신 당첨번호가 필요합니다.");
  const pool = Array.from({ length: 45 }, (_, i) => i + 1).filter((n) => !excluded.includes(n) && !fixed.includes(n));
  if (fixed.length + Math.min(pool.length, 6 - fixed.length) < 6) throw new Error("고정 번호와 제외 번호를 확인해 주세요.");
  const output: number[][] = [];
  for (let set = 0; set < count; set++) {
    let found: number[] | null = null;
    for (let attempt = 0; attempt < 20000; attempt++) {
      let candidate = [...fixed];
      if (counts) {
        for (let i = 0; i < 5; i++) {
          const available = pool.filter((n) => n >= ranges[i][0] && n <= ranges[i][1]);
          const already = fixed.filter((n) => n >= ranges[i][0] && n <= ranges[i][1]).length;
          const needed = counts[i] - already;
          if (needed < 0 || needed > available.length) throw new Error("현재 고정/제외 번호와 분포 코드로 조합을 만들 수 없습니다.");
          candidate.push(...shuffled(available).slice(0, needed));
        }
        if (candidate.length !== 6) throw new Error("현재 분포 코드로 조합을 만들 수 없습니다.");
      } else {
        candidate.push(...shuffled(pool).slice(0, 6 - fixed.length));
      }
      candidate = [...new Set(candidate)].sort((a, b) => a - b);
      if (candidate.length !== 6) continue;
      if (carry !== null && candidate.filter((n) => previous.includes(n)).length !== carry) continue;
      if (pairEnd !== null && candidate.filter((n) => n % 10 === pairEnd).length !== 1) continue;
      if (pairEnd2 !== null && candidate.filter((n) => n % 10 === pairEnd2).length !== 2) continue;
      if (singleEnd !== null && candidate.filter((n) => n % 10 === singleEnd).length !== 3) continue;
      if (plusDiffs.some((diff) => !candidate.some((n, i) => i < 5 && candidate[i + 1] - n === diff))) continue;
      found = candidate;
      break;
    }
    if (!found) throw new Error("조건에 맞는 조합을 만들지 못했습니다. 조건을 완화해 주세요.");
    output.push(found);
  }
  return output;
}
function analyzeFrequency(windowSize: number, draws: Array<{ round: number; nums: number[] }>) {
  if (![10, 15, 20, 25, 30].includes(windowSize)) throw new Error("분석 회차 범위를 확인해 주세요.");
  const selectedDraws = draws.slice(0, windowSize);
  if (!selectedDraws.length) throw new Error("빈도분석을 하려면 당첨번호 자료가 필요합니다.");
  const freq = Array(46).fill(0);
  selectedDraws.forEach((draw) => draw.nums.forEach((n) => freq[n]++));
  return {
    hotPool: Array.from({ length: 45 }, (_, i) => i + 1).filter((n) => freq[n] >= 3),
    warmPool: Array.from({ length: 45 }, (_, i) => i + 1).filter((n) => freq[n] >= 1 && freq[n] <= 2),
    coldPool: Array.from({ length: 45 }, (_, i) => i + 1).filter((n) => freq[n] === 0),
    windowSize: selectedDraws.length,
  };
}
function generateFrequency(options: any, draws: Array<{ round: number; nums: number[] }>) {
  const windowSize = Number(options.windowSize);
  const hotCount = Number(options.hotCount), warmCount = Number(options.warmCount), coldCount = Number(options.coldCount);
  if ([hotCount, warmCount, coldCount].some((n) => !Number.isInteger(n) || n < 0 || n > 6) ||
      hotCount + warmCount + coldCount > 6) throw new Error("핫·미지근·미출수 선택 개수를 확인해 주세요.");
  const analysis = analyzeFrequency(windowSize, draws);
  const { hotPool, warmPool, coldPool } = analysis;
  if ((hotCount && hotPool.length < hotCount) || (warmCount && warmPool.length < warmCount) ||
      (coldCount && coldPool.length < coldCount)) throw new Error("선택한 분류에서 필요한 수를 고를 수 없습니다. 빈도분석 조건을 확인해 주세요.");
  const sets: number[][] = [], hotSets: number[][] = [], warmSets: number[][] = [], coldSets: number[][] = [];
  for (let i = 0; i < 5; i++) {
    const hot = shuffled(hotPool).slice(0, hotCount);
    const warm = shuffled(warmPool).slice(0, warmCount);
    const cold = shuffled(coldPool).slice(0, coldCount);
    const chosen = [...hot, ...warm, ...cold];
    const rest = shuffled(Array.from({ length: 45 }, (_, j) => j + 1).filter((n) => !chosen.includes(n)));
    sets.push([...chosen, ...rest.slice(0, 6 - chosen.length)].sort((a, b) => a - b));
    hotSets.push(hot); warmSets.push(warm); coldSets.push(cold);
  }
  return { sets, hotSets, warmSets, coldSets, ...analysis };
}
function generateSouthFilter(options: any) {
  const min = Number(options.min), max = Number(options.max);
  const odd = options.oddCount === "" || options.oddCount == null ? null : Number(options.oddCount);
  const qty = Number(options.count), start = options.startNumber === "" || options.startNumber == null ? null : Number(options.startNumber);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 21 || max > 255 || min > max) {
    throw new Error("합계 범위를 확인하세요.");
  }
  if (![5, 10, 20, 30, 50].includes(qty)) throw new Error("생성 세트 수를 확인하세요.");
  if (odd !== null && (!Number.isInteger(odd) || odd < 0 || odd > 6)) throw new Error("홀수 개수를 확인하세요.");
  if (start !== null && (!Number.isInteger(start) || start < 1 || start > 25)) throw new Error("시작수를 확인하세요.");
  const output: number[][] = [];
  for (let i = 0; i < qty; i++) {
    let found: number[] | null = null;
    for (let attempt = 0; attempt < 4000; attempt++) {
      const pool = Array.from({ length: 45 }, (_, j) => j + 1).filter((n) => start === null || n > start);
      const nums = shuffled(pool).slice(0, start === null ? 6 : 5);
      if (start !== null) nums.unshift(start);
      nums.sort((a, b) => a - b);
      const sum = nums.reduce((a, b) => a + b, 0);
      const oddCount = nums.filter((n) => n % 2).length;
      if (sum >= min && sum <= max && (odd === null || oddCount === odd)) found = nums;
      if (found) break;
    }
    if (found) output.push(found);
  }
  return output;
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
    const { data: latestAuth, error: latestAuthError } = await admin.auth.admin.getUserById(user.id);
    if (latestAuthError || !latestAuth?.user) {
      return respond({ error: "로그인 회원 정보를 확인하지 못했습니다." }, 401);
    }
    // Admin sessions are independently valid; single-device enforcement applies
    // only to ordinary members.
    if (latestAuth.user.app_metadata?.role !== "admin") {
      const presentedSessionId = tokenSessionId(token);
      const currentSessionId = String(latestAuth.user.app_metadata?.gold_active_session_id ?? "");
      if (!presentedSessionId || !currentSessionId || presentedSessionId !== currentSessionId) {
        return respond({ error: "다른 기기에서 로그인했거나 세션이 만료되었습니다. 다시 로그인해 주세요." }, 409);
      }
    }
    // Administrators are exempt from application-level generation caps.
    // Their server-verified role is taken from the freshly fetched Auth record.
    if (latestAuth.user.app_metadata?.role !== "admin") {
      try {
        const rate = await checkRateLimit(admin, serviceKey, "lotto-generate", user.id, 20, 60);
        if (!rate.allowed) return respond({ error: "번호 생성 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.", retry_after_seconds: rate.retryAfterSeconds }, 429);
      } catch (error) {
        console.error("lotto-generate rate limit:", error);
        return respond({ error: "요청 제한 서비스를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 503);
      }
    }

    // Authorization decisions must use the latest server-side account metadata,
    // not potentially stale app_metadata embedded in the presented JWT.
    const currentUser = latestAuth.user;
    if (currentUser.app_metadata?.must_change_password === true) {
      return respond({ error: "임시 비밀번호를 변경한 뒤 번호 생성을 이용해 주세요." }, 403);
    }

    const body = await req.json();
    const methodKey = String(body?.method_key ?? "");
    const options = body?.options ?? {};
    const isAdmin = currentUser.app_metadata?.role === "admin";
    let district = "";
    if (!isAdmin) {
      if (currentUser.app_metadata?.member_plan_status !== "approved" || currentUser.app_metadata?.member_plan_activated !== true) {
        return respond({ error: "승인된 회원만 번호 조합을 생성할 수 있습니다." }, 403);
      }
      const { data: sub, error: subError } = await admin.from("member_subscriptions")
        .select("tier,expires_at").eq("user_id", user.id).maybeSingle();
      if (subError || !sub || !districts.includes(String(sub.tier ?? "")) ||
          !sub.expires_at || new Date(sub.expires_at).getTime() <= Date.now()) {
        return respond({ error: "유효한 회원권을 확인하지 못했습니다." }, 403);
      }
      district = String(sub.tier);
    }
    if (!/^[a-z][a-z0-9_]{2,63}$/.test(methodKey)) return respond({ error: "생성 방법 정보를 확인해 주세요." }, 400);
    const { data: method, error: methodError } = await admin.from("central_generation_methods")
      .select("method_key,district").eq("method_key", methodKey).eq("active", true).maybeSingle();
    const methodDistrictIndex = districts.indexOf(String(method?.district ?? ""));
    const memberDistrictIndex = districts.indexOf(district);
    if (methodError || !method || (!isAdmin && (methodDistrictIndex < 0 || methodDistrictIndex > memberDistrictIndex))) {
      return respond({ error: "현재 회원권에서 사용할 수 없는 생성 방법입니다." }, 403);
    }

    let result: any;
    if (methodKey === "east_frequency_recommendation" && body?.action === "analyze") {
      const draws = validDraws(body?.draws ?? []);
      result = analyzeFrequency(Number(options.windowSize), draws);
    } else if (methodKey === "west_standard_combination") {
      const draws = validDraws(body?.draws ?? []);
      const count = Number(options.count);
      if (![5, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100].includes(count)) {
        return respond({ error: "생성 세트 수를 확인해 주세요." }, 400);
      }
      result = { sets: generateStandard(options, draws, count) };
    } else if (methodKey === "south_band_code") {
      const draws = validDraws(body?.draws ?? []);
      result = { sets: generateStandard({
        fixed: options.fixed ?? [], excluded: options.excluded ?? [],
        distCode: options.distCode ?? "", carryCount: "", pairEnd: "", pairEnd2: "", singleEnd: "", plusDiffs: [],
      }, draws, 5) };
    } else if (methodKey === "east_frequency_recommendation") {
      const draws = validDraws(body?.draws ?? []);
      result = generateFrequency(options, draws);
    } else if (methodKey === "south_filter_combination") {
      result = { sets: generateSouthFilter(options) };
    } else {
      return respond({ error: "이 생성 방법은 서버 생성 기능이 아직 연결되지 않았습니다." }, 400);
    }
    return respond({ success: true, method_key: methodKey, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : "번호 조합 생성 중 오류가 발생했습니다.";
    console.error("lotto-generate:", error);
    return respond({ error: message }, 400);
  }
});
