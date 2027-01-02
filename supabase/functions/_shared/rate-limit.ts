export type RateLimitResult = {
  allowed: boolean;
  retryAfterSeconds: number;
};

export async function checkRateLimit(
  admin: { rpc: (name: string, args: Record<string, unknown>) => Promise<{ data: any; error: any }> },
  secret: string,
  scope: string,
  identity: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  if (!secret || !scope || !identity) throw new Error("RATE_LIMIT_INPUT_INVALID");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(scope + ":" + identity),
  );
  const keyHash = Array.from(new Uint8Array(signature))
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
  const { data, error } = await admin.rpc("consume_edge_rate_limit", {
    p_key_hash: keyHash,
    p_action: scope,
    p_limit: limit,
    p_window_seconds: windowSeconds,
  });
  if (error) throw new Error("RATE_LIMIT_BACKEND_UNAVAILABLE");
  const row = Array.isArray(data) ? data[0] : data;
  if (typeof row?.allowed !== "boolean") throw new Error("RATE_LIMIT_RESPONSE_INVALID");
  return {
    allowed: row.allowed,
    retryAfterSeconds: Math.max(1, Number(row.retry_after_seconds) || windowSeconds),
  };
}
