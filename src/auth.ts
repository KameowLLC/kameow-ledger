// Checks the sign-in token (JWT) Cloudflare Access adds to a request, so that reaching the Worker around Access lets nobody in.
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Env } from "./env";
import { inLang, listOf, msg, say, type Value } from "./i18n";

let jwks: { domain: string; set: ReturnType<typeof createRemoteJWKSet> } | null = null;

export async function verifyAccess(
  req: Request,
  env: Env,
  /** For tests only: keys of their own, instead of fetching Access's */
  keys?: JWTVerifyGetKey,
): Promise<{ ok: true; email: string } | { ok: false; reason: string }> {
  if (env.DEV_NO_AUTH === "1") {
    const host = new URL(req.url).hostname;
    if (host === "localhost" || host === "127.0.0.1") return { ok: true, email: "dev@localhost" };
    return { ok: false, reason: say("DEV_NO_AUTH 只能在本機使用") };
  }
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return { ok: false, reason: say("尚未設定 ACCESS_TEAM_DOMAIN 和 ACCESS_AUD") };
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return { ok: false, reason: say("沒有登入憑證") };
  const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
  if (!keys) {
    if (!jwks || jwks.domain !== env.ACCESS_TEAM_DOMAIN) {
      jwks = { domain: env.ACCESS_TEAM_DOMAIN, set: createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)) };
    }
    keys = jwks.set;
  }
  try {
    const { payload } = await jwtVerify(token, keys, { issuer, audience: env.ACCESS_AUD });
    return { ok: true, email: typeof payload.email === "string" ? payload.email : "" };
  } catch (e) {
    console.warn("Access refused a sign-in:", inLang("en", () => accessErrorReason(e, token, env)));
    return { ok: false, reason: accessErrorReason(e, token, env) };
  }
}

const EMPTY = msg("（空的）");
/** The token's issuer for an error message: text as it is, anything else as JSON, nothing as "（空的）". */
const issuerText = (iss: unknown): Value => (iss == null ? EMPTY : typeof iss === "string" ? iss : JSON.stringify(iss));

/**
 * Why a token was refused, said so that a wrong setting can be seen at once. Of the token it shows only aud and iss,
 * which are no secret: whoever has a token has been through Access.
 */
export function accessErrorReason(e: unknown, token: string, env: Pick<Env, "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD">): string {
  const err = e as { code?: string; claim?: string };
  const domain = env.ACCESS_TEAM_DOMAIN ?? "";
  let claims: { aud?: unknown; iss?: unknown } = {};
  try {
    claims = decodeJwt(token);
  } catch {
    return say("登入憑證格式不對");
  }
  const auds = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).filter((a): a is string => typeof a === "string");
  switch (err.code) {
    case "ERR_JWT_EXPIRED":
      return say("登入憑證已過期，重新整理頁面或重新登入");
    case "ERR_JWT_CLAIM_VALIDATION_FAILED":
      if (err.claim === "aud") {
        return say("憑證的 AUD 和設定的 ACCESS_AUD 不符。憑證是 {token}，設定是 {setting}。到 Access 應用程式的 Overview 複製正確的 AUD", { token: auds.length ? listOf(auds) : EMPTY, setting: env.ACCESS_AUD ?? "" });
      }
      if (err.claim === "iss") {
        return say("憑證的簽發者是 {token}，和設定的 ACCESS_TEAM_DOMAIN（{setting}）不符", { token: issuerText(claims.iss), setting: domain });
      }
      if (err.claim === "nbf" || err.claim === "iat") return say("登入憑證的時間不對，重新整理頁面再試一次");
      return say("登入憑證的 {claim} 不符", { claim: err.claim ?? msg("欄位") });
    case "ERR_JWKS_NO_MATCHING_KEY":
    case "ERR_JWS_SIGNATURE_VERIFICATION_FAILED":
      return say("登入憑證的簽章對不上 {domain} 的公鑰，檢查 ACCESS_TEAM_DOMAIN", { domain });
    case "ERR_JWKS_TIMEOUT":
    case "ERR_JWKS_INVALID":
    case undefined:
      return say("抓不到 {domain} 的 Access 公鑰，檢查 ACCESS_TEAM_DOMAIN", { domain });
    default:
      return say("登入憑證無效（{code}）", { code: err.code });
  }
}
