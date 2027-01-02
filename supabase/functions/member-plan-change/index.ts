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

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  if (origin && !allowedOrigins.has(origin)) {
    return new Response("origin not allowed", { status: 403, headers: { "Vary": "Origin" } });
  }
  const respond = (body: unknown, status = 200) => reply(body, status, origin);

  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(origin) });
  return respond({
    success: false,
    error: "회원권 변경 기능은 종료되었습니다. 입금 확인 후 운영자가 실제 입금액에 맞춰 회원권을 지정합니다.",
  }, 410);
});
