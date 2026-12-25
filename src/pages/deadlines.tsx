// The 提醒事項 page: the open and the done 提醒事項 of a tab (all, one category, or the 訂閱 list worked out from the
// 交易), the count on each tab, and adding, completing, extending and deleting. 偵測續約 is a 常用指令 of the
// AI 指令; this page has no button for it.
// For the owner only: no AI reads this loader (the AI 指令's list_reminders loads its own data).
import type { FC } from "hono/jsx";
import {
  CATEGORIES, DEADLINE_FIELDS as F, REPEAT_OPTIONS, URGENT_DAYS, addCustomDeadline, completeDeadline, deadlineFromForm,
  deleteCustomDeadline, doneDeadlines, extendDeadline, openDeadlines, reopenDeadline, setDeadlineCategory,
  type Deadline, type DeadlineCategory, type OpenDeadline,
} from "../deadlines";
import { CATEGORY_LABEL, REPEAT_LABEL } from "../labels";
import { getCategories, type Category } from "../categories";
import { msg, named, rich, say } from "../i18n";
import { getSettings, type Settings } from "../settings";
import { str } from "../lib/form";
import { bizDate, fmtMoney } from "../lib/util";
import { listSubscriptions } from "../reports/subscriptions";
import { Send } from "../views/send";
import { DueChip } from "../views/status";
import { Dialog, Field, OpenDialog, PageHead, Tabs } from "../views/ui";
import { backTo, page, pageRoutes, type C } from "./page";

/** The tab: all, one category, or 訂閱 (a read-only list worked out from the 交易, not a 提醒事項 category) */
export type DeadlineView = { kind: "all" } | { kind: "category"; category: DeadlineCategory } | { kind: "subscription" };

export function deadlineView(q: string | undefined): DeadlineView {
  if (q === "subscription") return { kind: "subscription" };
  if ((CATEGORIES as readonly string[]).includes(q ?? "")) return { kind: "category", category: q as DeadlineCategory };
  return { kind: "all" };
}

export interface DeadlinesPage {
  view: DeadlineView;
  settings: Settings;
  /** The tab's open 提醒事項, soonest first */
  open: OpenDeadline[];
  /** The tab's 20 most recently done */
  done: Deadline[];
  /** How many are open in all and in each category (the numbers on the tabs) */
  counts: { all: number } & Record<DeadlineCategory, number>;
  subscriptions: Awaited<ReturnType<typeof listSubscriptions>>;
  cats: Category[];
}

export async function loadDeadlinesPage(db: D1Database, today: string, view: DeadlineView): Promise<DeadlinesPage> {
  const [settings, allOpen, allDone, subscriptions, cats] = await Promise.all([
    getSettings(db),
    openDeadlines(db, today),
    doneDeadlines(db),
    listSubscriptions(db, today),
    getCategories(db),
  ]);
  const inView = (d: Deadline) => view.kind !== "category" || d.category === view.category;
  const counts = { all: allOpen.length } as DeadlinesPage["counts"];
  for (const k of CATEGORIES) counts[k] = allOpen.filter((d) => d.category === k).length;
  return {
    view, settings, counts, subscriptions, cats,
    open: allOpen.filter(inView),
    done: allDone.filter(inView).slice(0, 20),
  };
}

const catLabel = (c: string) => named(CATEGORY_LABEL, c);

/** The 類別 of a 提醒事項 the owner added, in its row: picking another sends at once. */
const CategoryPick: FC<{ id: string; category: string }> = ({ id, category }) => (
  <Send to={`/deadlines/${id}/category`} on="change">
    <select id={`dl-${id}-category`} name="category" aria-label={say(F.category.label)} style="width:auto;min-width:90px">
      {CATEGORIES.map((k) => <option value={k} selected={category === k}>{catLabel(k)}</option>)}
    </select>
  </Send>
);

/**
 * A new 提醒事項's fields, as `deadlineFromForm` reads them: the 新增提醒事項 dialog's and the AI 指令's 新增提醒事項
 * card's. `id` prefixes their ids; `r`: what they start from (none: an empty one, 其他, not repeating).
 */
export const ReminderFields: FC<{ id: string; r?: Partial<Pick<Deadline, "title" | "due_date" | "note">> & { category?: DeadlineCategory; repeat_months?: number } }> = ({ id, r = {} }) => (
  <>
    <Field label={say(F.title.label)} id={`${id}-title`}><input id={`${id}-title`} type="text" name="title" value={r.title} {...F.title.input} placeholder={say("例如：註冊代理人續約")} /></Field>
    <div class="row">
      <Field label={say("{label}（重複的話填第一期）", { label: F.due_date.label })} id={`${id}-due_date`}><input id={`${id}-due_date`} type="date" name="due_date" value={r.due_date} required /></Field>
      <Field label={say(F.category.label)} id={`${id}-category`}>
        <select id={`${id}-category`} name="category">{CATEGORIES.map((k) => <option value={k} selected={k === (r.category ?? "other")}>{catLabel(k)}</option>)}</select>
      </Field>
    </div>
    <Field label={say(F.repeat_months.label)} id={`${id}-repeat_months`}>
      <select id={`${id}-repeat_months`} name="repeat_months">
        {REPEAT_OPTIONS.map((n) => <option value={String(n)} selected={n === (r.repeat_months ?? 0)}>{n > 0 ? say("{name}（{note}）", { name: REPEAT_LABEL[n], note: msg("完成後自動排下一期") }) : say(REPEAT_LABEL[n])}</option>)}
      </select>
    </Field>
    <Field label={say(F.note.label)} id={`${id}-note`}><input id={`${id}-note`} type="text" name="note" value={r.note ?? ""} {...F.note.input} placeholder={say("例如：$125/年，從 Mercury 信用卡扣")} /></Field>
  </>
);

/** openNew: open the new 提醒事項 dialog on load. */
export const DeadlinesView: FC<DeadlinesPage & { openNew: boolean }> = (p) => {
  const { settings: s, open, done, counts, subscriptions: subs, cats, openNew } = p;
  const subsView = p.view.kind === "subscription";
  const cat = p.view.kind === "category" ? p.view.category : null;
  return (
    <>
      <PageHead title={say("提醒事項")} sub={say("續約、年度報稅和年報：會重複的事項按「完成」後，系統自動排好下一期。每月的訂閱從交易自動算出，不用提醒。")}>
        <OpenDialog target="dlg-deadline">{say("＋ 新增提醒事項")}</OpenDialog>
      </PageHead>
      <Dialog id="dlg-deadline" title={say("新增提醒事項")} action="/deadlines" open={openNew}>
        <ReminderFields id="deadline-new" r={{ category: cat ?? "other" }} />
      </Dialog>
      <Tabs label={say("提醒事項的類別")} items={[
        ["/deadlines", `${say("全部##頁籤")} ${counts.all}`, !cat && !subsView],
        ...CATEGORIES.map((k): [string, string, boolean] => [`/deadlines?category=${k}`, `${catLabel(k)} ${counts[k]}`, cat === k]),
        ["/deadlines?category=subscription", `${say("訂閱")} ${subs.items.length}`, subsView],
      ]} />
      {subsView ? (
        <>
          <div class="tiles" style="max-width:560px">
            <div class="tile"><div class="k">{say("每月合計")}</div><div class="v">{fmtMoney(subs.monthly_cents)}</div></div>
            <div class="tile"><div class="k">{say("一年約")}</div><div class="v">{fmtMoney(subs.monthly_cents * 12)}</div></div>
          </div>
          <div class="tablewrap">
            <table class="cards">
              <thead><tr><th>{say("對象")}</th><th>{say("科目")}</th><th>{say("最近一次扣款")}</th><th class="num">{say("金額")}</th><th class="num">{say("近 13 個月")}</th></tr></thead>
              <tbody>
                {subs.items.length === 0 && <tr><td colspan={5} class="muted">{say("還沒有找到每月固定扣款的對象。")}</td></tr>}
                {subs.items.map((x) => (
                  <tr>
                    <td><a href={`/transactions?q=${encodeURIComponent(x.name)}&direction=out`}>{x.name}</a></td>
                    <td class="small">{x.category_code} {cats.find((k) => k.code === x.category_code)?.name}</td>
                    <td data-col={say("最近一次扣款")} style="white-space:nowrap">{x.last_date}</td>
                    <td class="num" data-col={say("金額")}>{fmtMoney(x.last_cents)}{x.prev_cents != null && <div><span class="chip warn">{say("金額變了：上次 {prev}", { prev: fmtMoney(x.prev_cents) })}</span></div>}</td>
                    <td class="num muted" data-col={say("近 13 個月")}>{say("{n} 筆", { n: x.count })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p class="small muted">{say("這份清單直接從交易紀錄算出來，不用維護也不用按完成：同一個對象近 13 個月至少 3 筆支出、間隔約一個月、最近 45 天內還有扣款。停止扣款的對象過 45 天會自動消失；合計用的是每個對象最近一次的金額。")}</p>
        </>
      ) : (
      <>
      {!s.formation_date && (
        <div class="alert"><div>{rich("還沒填公司成立日，系統算不出 Form 5472 和懷俄明州年報的期限。<a>去設定</a>", { a: (x) => <a href="/settings">{x}</a> })}</div></div>
      )}
      <div class="tablewrap">
        <table class="cards">
          <thead><tr><th>{say("項目")}</th><th>{say("類別")}</th><th>{say("到期日")}</th><th>{say("還有")}</th><th></th></tr></thead>
          <tbody>
            {open.length === 0 && <tr><td colspan={5} class="muted">{cat ? say("沒有待辦的{category}事項。", { category: CATEGORY_LABEL[cat] }) : say("沒有待辦的提醒事項。")} <a href={`/deadlines?new=1${cat ? `&category=${cat}` : ""}`} data-open="dlg-deadline">{say("新增一筆")}</a></td></tr>}
            {open.map((d) => (
              <tr>
                <td>
                  <strong>{d.title}</strong>
                  {!!d.extended && <span class="chip">{say("已延期")}</span>}
                  {d.repeat_months > 0 && <span class="chip">{say(REPEAT_LABEL[d.repeat_months])}</span>}
                  {d.note && <div class="small muted">{d.note}</div>}
                </td>
                <td>
                  {d.kind === "custom" ? (
                    <CategoryPick id={d.id} category={d.category} />
                  ) : (
                    <span class="small">{catLabel(d.category)}</span>
                  )}
                </td>
                <td style="white-space:nowrap">{d.due_date}</td>
                <td><DueChip due={d.due} /></td>
                <td>
                  <div class="row">
                    <Send to={`/deadlines/${d.id}/done`}><button type="submit">{say("完成")}</button></Send>
                    {d.kind === "form_5472" && !d.extended && (
                      <Send to={`/deadlines/${d.id}/extend`}><button class="ghost" type="submit">{say("標記已申請延期")}</button></Send>
                    )}
                    {d.kind === "custom" && (
                      <Send to={`/deadlines/${d.id}/delete`}><button class="ghost" type="submit">{say("刪除")}</button></Send>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {done.length > 0 && (
        <>
          <h2>{say("已完成##清單")}</h2>
          <div class="tablewrap">
            <table class="cards">
              <thead><tr><th>{say("項目")}</th><th>{say("到期日")}</th><th>{say("完成日")}</th><th></th></tr></thead>
              <tbody>
                {done.map((d) => (
                  <tr>
                    <td>{d.title}</td>
                    <td data-col={say("到期日")}>{d.due_date}</td>
                    <td data-col={say("完成日")}>{bizDate(d.done_at!)}</td>
                    <td><Send to={`/deadlines/${d.id}/reopen`}><button class="ghost" type="submit">{say("改回未完成##按鈕")}</button></Send></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <p class="small muted">{say("到期前 {n} 天開始在總覽提醒，剩 {urgent} 天內或逾期會標成紅色。每月重複的事項只在最後 {urgent} 天提醒，逾期才標紅。辦完按「完成」，提醒就會消失。", { n: s.reminder_days, urgent: URGENT_DAYS })}</p>
      <p class="small muted">{say("系統算出的日期只是提醒用（IRS 期限遇週末和華盛頓特區假日會順延），實際以 IRS 和懷俄明州政府公告為準。")}</p>
      </>
      )}
    </>
  );
};

export const deadlinesRoutes = pageRoutes();

deadlinesRoutes.get("/deadlines", async (c) =>
  page(c, say("提醒事項"), <DeadlinesView {...await loadDeadlinesPage(c.env.DB, bizDate(), deadlineView(c.req.query("category")))} openNew={c.req.query("new") === "1"} />),
);

deadlinesRoutes.post("/deadlines", async (c) => {
  const v = deadlineFromForm(await c.req.parseBody());
  await addCustomDeadline(c.env.DB, v, bizDate());
  return c.redirect(`/deadlines?category=${v.category}`, 303);
});

// What a row's controls do shows in the lists and in the tabs' counts, so each leads back to the page, on the tab it was
const listAgain = (c: C) => c.redirect(backTo(c, "/deadlines"), 303);

deadlinesRoutes.post("/deadlines/:id/category", async (c) => {
  await setDeadlineCategory(c.env.DB, c.req.param("id"), str((await c.req.parseBody()).category));
  return listAgain(c);
});
// From this page, or from the 警示 on 總覽 (標記完成), which an empty answer removes
deadlinesRoutes.post("/deadlines/:id/done", async (c) => {
  await completeDeadline(c.env.DB, c.req.param("id"), bizDate());
  return str((await c.req.parseBody()).from) === "overview" ? c.body("") : listAgain(c);
});
deadlinesRoutes.post("/deadlines/:id/reopen", async (c) => {
  await reopenDeadline(c.env.DB, c.req.param("id"), bizDate());
  return listAgain(c);
});
deadlinesRoutes.post("/deadlines/:id/extend", async (c) => {
  await extendDeadline(c.env.DB, c.req.param("id"), bizDate());
  return listAgain(c);
});
deadlinesRoutes.post("/deadlines/:id/delete", async (c) => {
  await deleteCustomDeadline(c.env.DB, c.req.param("id"), bizDate());
  return listAgain(c);
});
