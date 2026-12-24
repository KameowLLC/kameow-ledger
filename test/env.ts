// The environments the tests run in, by name. The base is `env` of cloudflare:test: wrangler.jsonc and the migrations, the
// same on every computer (vitest.config.ts). What a test needs on top of it is a variation, and variations combine:
//
//   envWith(staging, backups)
//   envWith(backups, { CF_ACCOUNT_ID: "" })   // a value only this test is about
//
// Every key, ID and address here is made up.
import { env, type D1Migration } from "cloudflare:test";
import type { Env as AppEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
  /** Vite's: the files a pattern finds, read when the tests are built */
  interface ImportMeta {
    glob(pattern: string, opts: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}

declare module "vitest" {
  interface ProvidedContext {
    /** The settings of wrangler.jsonc the tests run with (vitest.config.ts) */
    wranglerConfig: { vars: Record<string, string> };
  }
}

/** The base with these variations over it; a later one wins. An environment is a variation too: `envWith(E, staging)`. */
export const envWith = (...variations: Partial<AppEnv>[]): Cloudflare.Env => Object.assign({}, env, ...variations);

/** Cloudflare Access is set up, so a request needs a sign-in */
export const signIn = { ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud" };
/** No sign-in, as on a developer's computer. `get`, `post` and `html` (test/helpers.ts) add it themselves */
export const noSignIn = { DEV_NO_AUTH: "1" };

/** The daily backup has all it needs */
export const backups = { CF_API_TOKEN: "t", CF_ACCOUNT_ID: "acc", D1_DATABASE_ID: "dbid" };
/** Staging as it is deployed: it has its vars, and nobody set the secret CF_API_TOKEN */
export const staging = { ENV_NAME: "staging", CF_ACCOUNT_ID: "acc", D1_DATABASE_ID: "dbid" };

/** The data comes from the Mercury sandbox */
export const sandbox = { MERCURY_API_BASE: "https://api-sandbox.mercury.com/api/v1" };

/** Both AI providers have their key, and answer with the model the code names */
export const aiKeys = { ANTHROPIC_API_KEY: "test-anthropic", OPENAI_API_KEY: "test-openai", AI_MODEL: "", OPENAI_MODEL: "" };

/** Mercury's webhook has its signing secret */
export const mercuryWebhook = { MERCURY_WEBHOOK_SECRET: "whsec_test_secret" };

/** The account of `oneStripe`. A Stripe in memory holds its records under this key */
export const STRIPE = { name: "Example Stripe", key: "rk_test_example" };
/** One Stripe account is configured */
export const oneStripe = { STRIPE_ACCOUNTS: JSON.stringify([STRIPE]) };

const mail = { STATUS_EMAIL_FROM: "ledger@example.com", STATUS_EMAIL_TO: "me@example.com", SITE_URL: "https://ledger.example.com/" };

/** A mail that was sent, as Cloudflare's send_email binding gets it */
export type SentMail = { from: string; to: string; subject: string; text: string; html: string; attachments?: { filename: string; type: string; content: string; disposition: string }[] };

/** Mail is set up. Nothing is really sent: each mail is recorded in `sent`. */
export function mailer(...variations: Partial<AppEnv>[]) {
  const sent: SentMail[] = [];
  const record = (m: SentMail): SentMail =>
    m.attachments ? { ...m, attachments: m.attachments.map((a) => ({ ...a, content: decodeAttachment(a.content) as string })) } : m;
  const EMAIL = { send: async (m: SentMail) => (sent.push(record(m)), { messageId: "m1" }) } as unknown as SendEmail;
  return { sent, E: envWith(...variations, mail, { EMAIL }) };
}

/** Mail is set up, but every mail fails, as when the sender's domain is not verified yet */
export const brokenMail = { ...mail, EMAIL: { send: async () => { throw new Error("E_SENDER_NOT_VERIFIED"); } } as unknown as SendEmail };

/**
 * Reads a string attachment the way the real binding does: as base64. Plain text that is not base64 throws, so a
 * mail that would arrive broken fails its test. The recorded content is the decoded text.
 */
function decodeAttachment(content: unknown): unknown {
  if (typeof content !== "string") return content;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(content)) throw new Error(`附件不是 base64：${content.slice(0, 40)}`);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(atob(content), (ch) => ch.charCodeAt(0)));
}
