// 驗證 Cloudflare Access 附上的登入憑證（JWT）。即使有人繞過 Access 直接連到 Worker 也進不來。
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Env } from "./env";

let jwks: { domain: string; set: ReturnType<typeof createRemoteJWKSet> } | null = null;

export async function verifyAccess(
  req: Request,
  env: Env,
  /** 只給測試用：換成本機的金鑰，不去抓 Access 的公鑰 */
  keys?: JWTVerifyGetKey,
): Promise<{ ok: true; email: string } | { ok: false; reason: string }> {
  if (env.DEV_NO_AUTH === "1") {
    const host = new URL(req.url).hostname;
    if (host === "localhost" || host === "127.0.0.1") return { ok: true, email: "dev@localhost" };
    return { ok: false, reason: "DEV_NO_AUTH 只能在本機使用" };
  }
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return { ok: false, reason: "尚未設定 ACCESS_TEAM_DOMAIN 和 ACCESS_AUD" };
  const token = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return { ok: false, reason: "沒有登入憑證" };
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
    const reason = accessErrorReason(e, token, env);
    console.warn("Access 驗證失敗：", reason);
    return { ok: false, reason };
  }
}

/** The token's issuer for an error message: text as it is, anything else as JSON, nothing as "（空的）". */
const issuerText = (iss: unknown) => (iss == null ? "（空的）" : typeof iss === "string" ? iss : JSON.stringify(iss));

/**
 * 把驗證失敗的原因講清楚，設定錯在哪一眼就看得出來。
 * 這裡只顯示憑證裡的 aud 和 iss，它們不是秘密（能拿到憑證的人本來就過了 Access）。
 */
export function accessErrorReason(e: unknown, token: string, env: Pick<Env, "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD">): string {
  const err = e as { code?: string; claim?: string };
  let claims: { aud?: unknown; iss?: unknown } = {};
  try {
    claims = decodeJwt(token);
  } catch {
    return "登入憑證格式不對";
  }
  const auds = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).filter((a): a is string => typeof a === "string");
  switch (err.code) {
    case "ERR_JWT_EXPIRED":
      return "登入憑證已過期，重新整理頁面或重新登入";
    case "ERR_JWT_CLAIM_VALIDATION_FAILED":
      if (err.claim === "aud") {
        return `憑證的 AUD 和設定的 ACCESS_AUD 不符。憑證是 ${auds.join("、") || "（空的）"}，設定是 ${env.ACCESS_AUD}。到 Access 應用程式的 Overview 複製正確的 AUD`;
      }
      if (err.claim === "iss") {
        return `憑證的簽發者是 ${issuerText(claims.iss)}，和設定的 ACCESS_TEAM_DOMAIN（${env.ACCESS_TEAM_DOMAIN}）不符`;
      }
      if (err.claim === "nbf" || err.claim === "iat") return "登入憑證的時間不對，重新整理頁面再試一次";
      return `登入憑證的 ${err.claim ?? "欄位"} 不符`;
    case "ERR_JWKS_NO_MATCHING_KEY":
    case "ERR_JWS_SIGNATURE_VERIFICATION_FAILED":
      return `登入憑證的簽章對不上 ${env.ACCESS_TEAM_DOMAIN} 的公鑰，檢查 ACCESS_TEAM_DOMAIN`;
    case "ERR_JWKS_TIMEOUT":
    case "ERR_JWKS_INVALID":
      return `抓不到 ${env.ACCESS_TEAM_DOMAIN} 的 Access 公鑰，檢查 ACCESS_TEAM_DOMAIN`;
    default:
      if (err.code) return `登入憑證無效（${err.code}）`;
      return `抓不到 ${env.ACCESS_TEAM_DOMAIN} 的 Access 公鑰，檢查 ACCESS_TEAM_DOMAIN`;
  }
}
