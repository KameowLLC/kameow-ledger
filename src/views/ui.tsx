import type { Child, FC } from "hono/jsx";
import { APP_NAME, type Theme } from "../settings";
import type { Category } from "../categories";
import { UNCATEGORIZED } from "../category-roles";
import { reasonInWords } from "../ledger/provenance";
import type { TxnRowData } from "../ledger/query";
import { txnActions, txnShown, type Txn } from "../ledger/write";
import { HINT_MAX } from "../ai-view";
import { LANGS, dots, lang, say, type Label, type Lang } from "../i18n";
import { REVIEW_LABEL, STATUS_LABEL } from "../labels";
import { fmtMoney } from "../lib/util";
import { Reason, Send, sendTexts } from "./send";

// Line icons (24×24, stroke = currentColor)
const ICONS: Record<string, string> = {
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z",
  list: "M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01",
  inbox: "M22 12h-6l-2 3h-4l-2-3H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z",
  report: "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 13h8M8 17h5",
  lock: "M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4",
  calendar: "M4 5h16v16H4zM4 10h16M9 3v4M15 3v4",
  rules: "M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4",
  tree: "M12 3v6M12 9H6v4M12 9h6v4M4 13h4v4H4zM16 13h4v4h-4zM10 3h4",
  reconcile: "M3 7h5l7 10h6M3 17h5l2.5-3.5M15 7h6M18 4l3 3-3 3M18 14l3 3-3 3",
  bank: "M3 10l9-6 9 6M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18",
  history: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2",
  globe: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
};

export const Icon: FC<{ name: string }> = ({ name }) => (
  <svg class="ico" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d={ICONS[name]} />
  </svg>
);

// Sidebar groups: [path, label, icon]. Every entry is a page that exists.
const NAV: [string, Label, string][][] = [
  [
    ["/", "總覽", "home"],
    ["/command", "AI 指令", "spark"],
  ],
  [
    ["/transactions", "交易", "list"],
    ["/review", "待確認", "inbox"],
    ["/reports", "報表", "report"],
    ["/reconciliation", "對帳", "reconcile"],
    ["/periods", "關帳", "lock"],
    ["/deadlines", "提醒事項", "calendar"],
  ],
  [
    ["/categories", "會計科目", "tree"],
    ["/rules", "規則", "rules"],
    ["/accounts", "帳戶", "bank"],
  ],
  [
    ["/settings", "設定", "gear"],
    ["/activity", "紀錄", "history"],
  ],
];

/**
 * The language of every page, and of the mails (設定's language), on every page. Each language is by its own name, so it
 * can be found from a page in one the owner cannot read.
 */
const LanguageSwitch: FC = () => (
  <Send to="/language" on="change" class="lang">
    <Icon name="globe" />
    <select name="language" aria-label={say("語言")}>
      {(Object.keys(LANGS) as Lang[]).map((l) => <option value={l} lang={l} selected={l === lang()}>{LANGS[l]}</option>)}
    </select>
  </Send>
);

/** `envName` marks every page of an environment that has a name (staging); `sandbox`: its 交易 are the Mercury sandbox's. */
export const Layout: FC<{ title: string; path: string; company?: string; theme?: Theme; envName?: string; sandbox?: boolean; children?: Child }> = ({ title, path, company, theme = "system", envName, sandbox, children }) => {
  const envTag = envName?.trim();
  const org = company?.trim() || APP_NAME;
  return (
    <html lang={lang()} data-theme={theme === "system" ? undefined : theme}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <meta name="color-scheme" content={theme === "system" ? "light dark" : theme} />
        <title>{envTag ? `[${envTag}] ` : ""}{say("{title}｜{org}", { title, org })}</title>
        <link rel="stylesheet" href="/style.css" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <script src="/htmx.min.js" defer></script>
        <script src="/app.js" defer></script>
      </head>
      <body {...sendTexts()}>
        <div class="shell">
          <aside class="side">
            <div class="side-in">
              <div class="side-pages">
                <a class="org" href="/" title={org === APP_NAME ? APP_NAME : dots(org, APP_NAME)}>
                  <span class="org-name">{org}</span>
                </a>
                {envTag && <div class="env-tag" title={sandbox ? say("資料來自 Mercury 沙盒，不是正式帳本") : undefined}>{envTag}</div>}
                <nav aria-label={say("主選單")}>
                  {NAV.map((group) => (
                    <div class="nav-group">
                      {group.map(([href, label, icon]) => {
                        const on = href === "/" ? path === "/" : path.startsWith(href);
                        return (
                          <a href={href} class={on ? "on" : ""} aria-current={on ? "page" : undefined}>
                            <Icon name={icon} />
                            <span>{say(label)}</span>
                          </a>
                        );
                      })}
                    </div>
                  ))}
                </nav>
              </div>
              <LanguageSwitch />
            </div>
          </aside>
          <main>{children}</main>
        </div>
      </body>
    </html>
  );
};

/** The head of a page: its title and a line under it on the left, its buttons on the right. */
export const PageHead: FC<{ title: Child; sub?: Child; back?: [string, string]; children?: Child }> = ({ title, sub, back, children }) => (
  <div class="ph">
    <div class="ph-text">
      {back && <a class="ph-back" href={back[0]}>← {back[1]}</a>}
      <h1>{title}</h1>
      {sub && <div class="ph-sub">{sub}</div>}
    </div>
    {children && <div class="ph-actions">{children}</div>}
  </div>
);

/** The button that opens a dialog (in the PageHead, on the right). */
export const OpenDialog: FC<{ target: string; ghost?: boolean; children?: Child }> = ({ target, ghost, children }) => (
  <button type="button" class={ghost ? "ghost" : undefined} data-open={target} aria-haspopup="dialog">{children}</button>
);

/**
 * A dialog with a form in it (新增, 編輯規則, 請 AI 重新分類), sent as any other (Send: `action`, `replace`); why it was
 * refused stands under its title. `open`: it opens with the page (a 「新增」 link on another page). `also`: a button
 * beside its own, at the foot's other end (刪除這條規則). `shown`: what an 編輯 dialog starts from (`Send`).
 */
export const Dialog: FC<{ id: string; title: string; action: string; submit?: string; open?: boolean; replace?: string; also?: Child; shown?: Record<string, unknown>; children?: Child }> = ({ id, title, action, submit = say("新增"), open, replace, also, shown, children }) => (
  <dialog id={id} class="modal" aria-labelledby={`${id}-title`} data-autoopen={open ? "1" : undefined}>
    <Send to={action} replace={replace} shown={shown}>
      <div class="modal-head">
        <h2 id={`${id}-title`}>{title}</h2>
        <button type="button" class="ghost modal-x" data-close aria-label={say("關閉")}>×</button>
      </div>
      <Reason />
      <div class="modal-body">{children}</div>
      <div class="modal-foot">
        <button type="button" class="ghost" data-close>{say("取消")}</button>
        <button type="submit">{submit}</button>
        {also && <div class="modal-also">{also}</div>}
      </div>
    </Send>
  </dialog>
);

/** A row of tabs inside a page: [address, label, whether it is the one shown]. `label` names the row for a screen reader. */
export const Tabs: FC<{ items: [string, string, boolean][]; label?: string }> = ({ items, label }) => (
  <nav class="tabs" aria-label={label}>
    {items.map(([href, label, on]) => (
      <a href={href} class={on ? "on" : ""} aria-current={on ? "page" : undefined}>{label}</a>
    ))}
  </nav>
);

/** The figures a page is about, first on the page: each a label, the figure and, if any, a line under it. */
export const Tiles: FC<{ items: { k: string; v: Child; s?: Child }[] }> = ({ items }) => (
  <div class="tiles">
    {items.map((t) => <div class="tile"><div class="k">{t.k}</div><div class="v">{t.v}</div>{t.s != null && <div class="s">{t.s}</div>}</div>)}
  </div>
);

export const Money: FC<{ cents: number; signed?: boolean }> = ({ cents, signed }) => (
  <span class={signed ? (cents < 0 ? "neg" : cents > 0 ? "pos" : "") : ""}>{fmtMoney(cents)}</span>
);

/**
 * A 會計科目 to file under: the active ones, and `value` whatever it is, so opening a form never replaces it. 待分類 is a
 * choice only where picking it is taken: `unfile`, on the 交易 list, sends the 交易 back to 待確認. Every other form ends
 * confirmed, which 待分類 cannot be.
 */
export const CategorySelect: FC<{ cats: Category[]; value: string; id?: string; name?: string; unfile?: boolean; attrs?: Record<string, string> }> = ({ cats, value, id, name = "category_code", unfile, attrs = {} }) => (
  <select id={id} name={name} {...attrs}>
    {cats
      .filter((c) => c.code === value || (c.active && (unfile || c.code !== UNCATEGORIZED)))
      .map((c) => (
        <option value={c.code} selected={c.code === value}>
          {c.code} {c.name}
        </option>
      ))}
  </select>
);

export const StatusChips: FC<{ t: Txn }> = ({ t }) => (
  <>
    {t.status !== "posted" ? <span class="chip">{say(STATUS_LABEL[t.status])}</span>
      : t.review_status === "needs_review" ? <a class="chip warn" href={`/review?first=${t.id}`} title={say("到待確認頁處理")}>{say(REVIEW_LABEL.needs_review)}</a>
      : <span class={t.review_status === "confirmed" ? "chip ok" : "chip"}>{say(REVIEW_LABEL[t.review_status])}</span>}
    {t.adjusts_txn_id && <span class="chip">{say("調整")}</span>}
  </>
);

/** A row of the 交易 list: the account under the payee, the amount last. Picking another 分類 sends at once, and the server answers with the row as it is then. */
export const TxnRow: FC<{ t: TxnRowData; cats: Category[] }> = ({ t, cats }) => (
  <tr id={`t-${t.id}`}>
    <td class="small" style="white-space:nowrap">{t.txn_date}</td>
    <td>
      <a href={`/transactions/${t.id}`}>{t.payee_raw || say("（無對象）")}</a>
      <div class="muted small">{dots(t.account_name, t.description)}</div>
    </td>
    <td>
      {txnActions(t).edit ? (
        <Send to={`/transactions/${t.id}/category`} replace={`#t-${t.id}`} on="change" shown={txnShown(t)}>
          <CategorySelect id={`t-${t.id}-category`} cats={cats} value={t.category_code} unfile attrs={{ class: "cat-pick", "aria-label": say("分類") }} />
        </Send>
      ) : (
        <span class="small">
          {t.category_code} {cats.find((c) => c.code === t.category_code)?.name}
          {t.effective_category_code !== t.category_code && <span class="muted">{say("（已調整為 {code}）", { code: t.effective_category_code })}</span>}
        </span>
      )}
    </td>
    <td>
      <StatusChips t={t} />
      {!!t.locked && t.status === "posted" && <span class="chip">{say("已關帳##交易")}</span>}
      {t.receipts > 0 && <span class="chip">{say("收據 {n}", { n: t.receipts })}</span>}
    </td>
    <td class="num amt"><Money cents={t.amount_cents} signed /></td>
  </tr>
);

/**
 * A labelled form control. The label names its control by id: a click on the label focuses the control, and the
 * label's own text is the control's whole name (a label wrapped around a select would also take in the chosen
 * option). Give it exactly one control, carrying the same id. An id is unique on its page, so a form that can show
 * more than once (one per 規則, 會計科目, 提案 or 待確認 card) puts its own key in the id.
 */
export const Field: FC<{ label: string; id: string; children?: Child }> = ({ label, id, children }) => (
  <div class="field">
    <label for={id}>{label}</label>
    {children}
  </div>
);

/**
 * The 請 AI 重新分類 dialog (待確認 and 交易明細). With replace, the answer replaces that element on the page (the
 * 待確認 card); without it, 交易明細 reloads.
 */
export const ReclassifyDialog: FC<{ t: TxnRowData; replace?: string }> = ({ t, replace }) => (
  <Dialog id={`ai-${t.id}`} title={say("請 AI 重新分類")} action={`/transactions/${t.id}/reclassify`} submit={say("重新分類")} replace={replace}>
    <p class="small muted" style="margin-top:0">
      {dots(t.payee_raw || say("（無對象）"), fmtMoney(t.amount_cents), t.txn_date)}
      {t.ai_reason && <><br />{reasonInWords(t, { before: true })}</>}
    </p>
    <Field label={say("給 AI 的補充說明（選填）")} id={`ai-${t.id}-hint`}>
      <textarea id={`ai-${t.id}-hint`} name="hint" rows={3} maxlength={HINT_MAX} placeholder={say("例如：這是換匯手續費；這是付給會計師的年費")}></textarea>
    </Field>
    {!replace && <input type="hidden" name="from" value="detail" />}
  </Dialog>
);
