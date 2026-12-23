// 網頁表單的小工具。表單送來的值是字串、檔案或沒送；這裡統一成字串，前後空白去掉。
import { z } from "zod";
import { isDay } from "./util";

export type Form = Record<string, unknown>;

/** 欄位的文字，前後空白去掉；沒送或不是文字就是空字串。 */
export const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** 空的就是 null。 */
export const optional = (v: unknown) => str(v) || null;

/** 核取方塊：表單送 "1" 或 "0"（搭配隱藏欄位）；完全沒送這個欄位時是 undefined，表示不改。 */
export const checkbox = (v: unknown) => (v === undefined ? undefined : str(v) === "1");

/** A day that exists, as YYYY-MM-DD: of a form, or of a tool the AI calls (the words are what either reads back). */
export const DAY = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "日期格式是 YYYY-MM-DD", abort: true })
  .refine(isDay, "沒有這一天");
