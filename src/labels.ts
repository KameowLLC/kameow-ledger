// What the codes the ledger stores read as: the status of a 交易, the 類型 of a 會計科目, the 外觀 in 設定… One list per
// column, for the pages, 紀錄 and every refusal alike, so a code is never shown as it is stored. Besides src/i18n.ts, types
// are all this module imports: src/lib/audit.ts reads it while it loads, and the modules that own these columns import that one.
import type { Category } from "./categories";
import type { DeadlineCategory, RepeatMonths } from "./deadlines";
import { labels, say, type Message } from "./i18n";
import type { Txn } from "./ledger/write";
import type { Settings } from "./settings";

export const STATUS_LABEL = labels<Txn["status"]>({ posted: "已入帳", pending: "處理中", void: "已作廢" });
export const REVIEW_LABEL = labels<Txn["review_status"]>({ needs_review: "待確認##狀態", auto: "自動", confirmed: "已確認" });

export const KIND_LABEL = labels<Category["kind"]>({ income: "收入", expense: "費用##類型", asset: "資產##類型", equity: "權益", transfer: "轉帳", suspense: "待分類" });

/** Where a 交易 or an account comes from: two names that no language translates, and a word */
export const sourceName = (source: Txn["source"]): string => ({ mercury: "Mercury", stripe: "Stripe", manual: say("手動") })[source];

/** The 類別 of a 提醒事項, on the page and its tabs, and how often it repeats. */
export const CATEGORY_LABEL = labels<DeadlineCategory>({ renewal: "續約", tax: "報稅", other: "其他" });
export const REPEAT_LABEL: Readonly<Record<number, Message>> = labels<`${RepeatMonths}`>({ 0: "不重複", 1: "每月", 3: "每季", 12: "每年" });

/** In the order 設定 offers them. */
export const THEME_LABEL = labels<Settings["theme"]>({ system: "跟著系統", light: "淺色", dark: "深色" });
export const EMAIL_MODE_LABEL = labels<Settings["email_mode"]>({ attention: "有事要處理才寄（每週一一定寄一封）", daily: "每天寄", off: "不寄" });
