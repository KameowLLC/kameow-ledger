// Mercury 交易原始資料（transactions.raw_json）唯一的解析處。
// 欄位名稱、Treasury 和一般交易的差異、GL code 的兩個來源，都只在這裡知道；其他地方讀 MercuryFacts。
import { labels } from "../i18n";

export interface MercuryFacts {
  /** Treasury 交易（沒有 kind，用 type 表示類型） */
  isTreasury: boolean;
  /** 交易類型：一般交易是 kind，Treasury 是 type */
  kind: string | null;
  status: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
  counterpartyNickname: string | null;
  cardId: string | null;
  /** generalLedgerCodeName 和 glAllocations[].glCodeName，去掉重複 */
  glCodes: string[];
  mercuryCategory: string | null;
  category: string | null;
  merchantCategories: string[];
  /** 外幣交易的幣別（不含 USD） */
  currencies: string[];
  related: { id: string; kind: string }[];
  createdAt: string | null;
  postedAt: string | null;
  estimatedDeliveryDate: string | null;
  failedAt: string | null;
  reasonForFailure: string | null;
  bankDescription: string | null;
  externalMemo: string | null;
  note: string | null;
  security: string | null;
  /** About a currency conversion: the text and number fields of currencyExchangeInfo */
  exchange: [string, string | number][];
  checkNumber: string | null;
  attachments: string[];
  missingReceipt: boolean;
  /** Only an address of mercury.com is taken */
  dashboardLink: string | null;
}

/** Mercury's transaction status in words, for the 交易明細 page and the AI 指令. */
export const MERCURY_STATUS_LABEL = labels({ pending: "處理中", sent: "已完成##付款", cancelled: "已取消", failed: "失敗", reversed: "已沖回", blocked: "被擋下" });

const EMPTY: MercuryFacts = {
  isTreasury: false, kind: null, status: null, counterpartyId: null, counterpartyName: null, counterpartyNickname: null, cardId: null,
  glCodes: [], mercuryCategory: null, category: null, merchantCategories: [], currencies: [], related: [],
  createdAt: null, postedAt: null, estimatedDeliveryDate: null, failedAt: null, reasonForFailure: null, bankDescription: null,
  externalMemo: null, note: null, security: null, exchange: [], checkNumber: null, attachments: [], missingReceipt: false, dashboardLink: null,
};

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const list = (v: unknown) => (Array.isArray(v) ? v.map(obj).filter((x): x is Record<string, unknown> => !!x) : []);
const uniq = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))];

/** Reads raw_json. One that does not read, or is no object, gives a result with nothing in it; it does not throw. */
export function mercuryFacts(rawJson: string | null | undefined): MercuryFacts {
  if (!rawJson) return EMPTY;
  let m: Record<string, unknown> | null;
  try {
    m = obj(JSON.parse(rawJson));
  } catch {
    return EMPTY;
  }
  if (!m) return EMPTY;
  const merchant = obj(m.merchant);
  const fx = obj(m.currencyExchangeInfo);
  const merchantCurrency = text(merchant?.currency);
  const link = text(m.dashboardLink);
  return {
    isTreasury: typeof m.type === "string" && !("kind" in m),
    kind: text(m.kind) ?? text(m.type),
    status: text(m.status),
    counterpartyId: text(m.counterpartyId),
    counterpartyName: text(m.counterpartyName),
    counterpartyNickname: text(m.counterpartyNickname),
    cardId: text(m.cardId),
    glCodes: uniq([text(m.generalLedgerCodeName), ...list(m.glAllocations).map((g) => text(g.glCodeName))]),
    mercuryCategory: text(m.mercuryCategory) ?? text(obj(m.mercuryCategory)?.name),
    category: text(obj(m.categoryData)?.name),
    merchantCategories: uniq([text(merchant?.category), text(merchant?.categoryCode), text(merchant?.mcc)]),
    currencies: uniq([
      ...(fx ? Object.entries(fx).filter(([k]) => /currency/i.test(k)).map(([, v]) => text(v)) : []),
      merchantCurrency && merchantCurrency !== "USD" ? merchantCurrency : null,
    ]),
    related: list(m.relatedTransactions).filter((r) => typeof r.id === "string").map((r) => ({ id: String(r.id), kind: text(r.relationKind) ?? "" })),
    createdAt: text(m.createdAt),
    postedAt: text(m.postedAt),
    estimatedDeliveryDate: text(m.estimatedDeliveryDate),
    failedAt: text(m.failedAt),
    reasonForFailure: text(m.reasonForFailure),
    bankDescription: text(m.bankDescription),
    externalMemo: text(m.externalMemo),
    note: text(m.note),
    security: text(m.security),
    exchange: fx ? Object.entries(fx).filter((e): e is [string, string | number] => typeof e[1] === "string" || typeof e[1] === "number") : [],
    checkNumber: text(m.checkNumber) ?? (typeof m.checkNumber === "number" ? String(m.checkNumber) : null),
    attachments: list(m.attachments).map((a) => text(a.fileName)).filter((x): x is string => !!x),
    missingReceipt: m.compliantWithReceiptPolicy === false,
    dashboardLink: link && /^https:\/\/([a-z0-9-]+\.)*mercury\.com\//.test(link) ? link : null,
  };
}

/**
 * 在 SQL 裡讀同樣的欄位（例如列出帳上出現過的值）。raw 是 raw_json 的 SQL 運算式。
 * 和 mercuryFacts 用同樣的規則：類型先看 kind 再看 type；GL code 有兩個來源。
 */
export const mercurySql = {
  /** 不是合法 JSON 時當作空物件，避免 json_extract 出錯 */
  safe: (col: string) => `CASE WHEN json_valid(${col}) THEN ${col} ELSE '{}' END`,
  kind: (raw: string) => `COALESCE(json_extract(${raw}, '$.kind'), json_extract(${raw}, '$.type'))`,
  counterpartyId: (raw: string) => `json_extract(${raw}, '$.counterpartyId')`,
  counterpartyName: (raw: string) => `json_extract(${raw}, '$.counterpartyName')`,
  cardId: (raw: string) => `json_extract(${raw}, '$.cardId')`,
  /** 每筆交易的每個 GL code 一列（txn_id, gl），table 是有 id 和 raw_json 的交易表別名，where 是額外條件 */
  glCodeRows: (table: string, where: string) => {
    const raw = mercurySql.safe(`${table}.raw_json`);
    return `SELECT ${table}.id AS txn_id, json_extract(${raw}, '$.generalLedgerCodeName') AS gl FROM transactions ${table} WHERE ${where}
      UNION ALL SELECT ${table}.id, json_extract(g.value, '$.glCodeName') FROM transactions ${table}, json_each(${raw}, '$.glAllocations') g WHERE ${where}`;
  },
};
