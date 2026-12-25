// The 會計科目 page: the 會計科目 in use by type tab (the 停用 ones too when asked), each with its description (what
// the AI classifies by), its normal side, its IRS 對應 and how many 交易 use it; editing one in place, and adding one in a dialog.
import type { FC } from "hono/jsx";
import {
  COA_FIELDS as F, NEW_KINDS, NEW_SORT_ORDER, categoryFromForm, categoryShown, createCategory, deactivationBlocker, editOf, getCategories, getCategory, newCategoryFromForm, normalSide,
  postedCountByCategory, updateCategory, type Category, type CategoryEdit, type CategoryInWords, type NewKind,
} from "../categories";
import { labels, lang, say, type Label } from "../i18n";
import { KIND_LABEL } from "../labels";
import { shownBy } from "../lib/audit";
import { LedgerError } from "../lib/errors";
import { Send } from "../views/send";
import { Dialog, Field, OpenDialog, PageHead, Tabs } from "../views/ui";
import { page, pageRoutes } from "./page";

// The page's tabs: [query value, name, the types it holds]
const COA_TABS: [string, Label, Category["kind"][]][] = [
  ["asset", "資產", ["asset"]],
  ["equity", "權益", ["equity"]],
  ["income", "收入", ["income"]],
  ["expense", "費用", ["expense"]],
  ["other", "其他", ["transfer", "suspense"]],
];
const SIDE_LABEL = labels({ debit: "借方", credit: "貸方" });

export interface CategoriesPage {
  cats: CategoryInWords[];
  /** 已入帳 交易 per 會計科目 */
  used: Awaited<ReturnType<typeof postedCountByCategory>>;
}

export async function loadCategories(db: D1Database): Promise<CategoriesPage> {
  const [cats, used] = await Promise.all([getCategories(db), postedCountByCategory(db)]);
  return { cats, used };
}

/**
 * The 類型 and 代碼 of a new 會計科目 (fixed once it is made), as the 新增科目 dialog and the AI 指令's 新增會計科目 card ask
 * them; `id` prefixes their ids.
 */
export const NewCoaFields: FC<{ id: string; type?: NewKind; code?: string }> = ({ id, type, code }) => (
  <div class="row">
    <Field label={say("類型")} id={`${id}-kind`}>
      <select id={`${id}-kind`} name="kind">{Object.entries(NEW_KINDS).map(([v, k]) => <option value={v} selected={v === type}>{say("{label}，代碼 {hint}", { label: k.label, hint: k.hint })}</option>)}</select>
    </Field>
    <Field label={say("代碼（4 位數）")} id={`${id}-code`}><input id={`${id}-code`} type="text" name="code" value={code} required pattern="\d{4}" maxlength={4} inputmode="numeric" /></Field>
  </div>
);

/**
 * A 會計科目's fields, as `categoryFromForm` reads them: the 新增科目 dialog's, each 會計科目's edit form's and the AI
 * 指令's 會計科目 cards'. `id` prefixes their ids; `e`: what they start from (none: a new one's). `active`: the 啟用 box
 * (an edit), kept on when the 會計科目 must stay active (`deactivationBlocker`): a disabled box is not sent, so a hidden
 * field sends it. `narrow`: one field a line, as a table row's edit form has room for.
 */
export const CoaFields: FC<{ id: string; e?: CategoryEdit; active?: { locked: boolean }; narrow?: boolean }> = ({ id, e, active, narrow }) => {
  const more = (
    <>
      <Field label={say("{label}（選填）", { label: F.irs_ref.label })} id={`${id}-irs_ref`}><input id={`${id}-irs_ref`} type="text" name="irs_ref" value={e?.irs_ref ?? ""} {...F.irs_ref.input} /></Field>
      <Field label={say("{label}（小的在前）", { label: F.sort_order.label })} id={`${id}-sort_order`}>
        <input id={`${id}-sort_order`} name="sort_order" value={String(e?.sort_order ?? NEW_SORT_ORDER)} {...F.sort_order.input} />
      </Field>
    </>
  );
  return (
    <>
      <input type="hidden" name="drawn_in" value={lang()} />
      <Field label={say(F.name.label)} id={`${id}-name`}><input id={`${id}-name`} type="text" name="name" value={e?.name} {...F.name.input} /></Field>
      <Field label={say("{label}（AI 會照這個分類）", { label: F.description.label })} id={`${id}-description`}>
        <textarea id={`${id}-description`} name="description" rows={3} {...F.description.input}>{e?.description}</textarea>
      </Field>
      {narrow ? more : <div class="row">{more}</div>}
      <div class="field"><label><input type="checkbox" name="always_review" value="1" checked={!!e?.always_review} /> {say("一律人工確認")}</label></div>
      {active && (
        <div class="field">
          <label><input type="checkbox" name="active" value="1" checked={!!e?.active} disabled={active.locked} /> {say("啟用##狀態")}</label>
          {active.locked && <><input type="hidden" name="active" value="1" /><span class="small muted">{say("系統或 Form 5472 會用到，不能停用")}</span></>}
        </div>
      )}
    </>
  );
};

/** kind: the tab asked for (all of them when it names none); inactive: list the 停用 ones too; openNew: open the new 科目 dialog on load. */
export const CategoriesView: FC<CategoriesPage & { kind?: string; inactive?: boolean; openNew: boolean }> = ({ cats: every, used, kind, inactive = false, openNew }) => {
  const tab = COA_TABS.find(([key]) => key === kind);
  const off = every.filter((k) => !k.active).length;
  const cats = inactive ? every : every.filter((k) => k.active);
  const shown = tab ? cats.filter((k) => tab[2].includes(k.kind)) : cats;
  const href = (key?: string) => {
    const qs = new URLSearchParams({ ...(key ? { kind: key } : {}), ...(inactive ? { inactive: "1" } : {}) }).toString();
    return qs ? `/categories?${qs}` : "/categories";
  };
  return (
    <>
      <PageHead title={say("會計科目")} sub={say("每筆交易都會記到一個科目，報表從這裡加總。說明文字會送給 AI 當分類依據，寫清楚哪些交易該歸這個科目。代碼和類型建立後不能改；不用的科目請停用，舊交易會保留原科目。")}>
        <OpenDialog target="dlg-cat">{say("＋ 新增科目")}</OpenDialog>
      </PageHead>
      <Dialog id="dlg-cat" title={say("新增科目")} action="/categories" open={openNew}>
        <NewCoaFields id="cat-new" />
        <CoaFields id="cat-new" />
      </Dialog>
      <div class="toolbar">
        <Tabs label={say("科目的類型")} items={[
          [href(), `${say("全部##頁籤")} ${cats.length}`, !tab],
          ...COA_TABS.map(([key, label, kinds]): [string, string, boolean] => [href(key), `${say(label)} ${cats.filter((k) => kinds.includes(k.kind)).length}`, tab?.[0] === key]),
        ]} />
        {/* A 停用 會計科目 is off the list until asked for: here it is found again and switched back on */}
        {off > 0 && (
          <form method="get" class="small">
            {tab && <input type="hidden" name="kind" value={tab[0]} />}
            <label><input type="checkbox" name="inactive" value="1" checked={inactive} data-autosubmit /> {say("顯示停用的科目（{n}）", { n: off })}</label>
          </form>
        )}
      </div>
      <div class="tablewrap">
        <table class="cards">
          <thead><tr><th>{say("科目")}</th><th>{say("類型")}</th><th title={say("這個科目的餘額正常在借方還是貸方")}>{say("借／貸")}</th><th>{say("IRS 對應")}</th><th class="num">{say("交易")}</th><th></th></tr></thead>
          <tbody>
            {shown.length === 0 && <tr><td colspan={6} class="muted">{say("這個類型還沒有科目。")}</td></tr>}
            {shown.map((k) => {
              const side = normalSide(k);
              const locked = !!deactivationBlocker(k);
              return (
                <tr id={`cat-${k.code}`} class={k.active ? undefined : "off"}>
                  <td>
                    <strong>{k.code} {k.name}</strong>{!k.active && <span class="chip">{say("停用##狀態")}</span>}{!!k.always_review && <span class="chip">{say("一律人工確認")}</span>}
                    <div class="small muted">{k.description}</div>
                  </td>
                  <td class="small" style="white-space:nowrap">{say(KIND_LABEL[k.kind])}</td>
                  <td class="small" style="white-space:nowrap">{side ? say(SIDE_LABEL[side]) : <span class="muted" title={say("內部轉帳、待分類和市值變動沒有固定方向")}>—</span>}</td>
                  <td class="small">{k.irs_ref || <span class="muted">—</span>}</td>
                  <td class="small num" data-col={say("交易")}>{say("{n} 筆", { n: used.get(k.code) ?? 0 })}</td>
                  <td>
                    <details>
                      <summary class="small" style="white-space:nowrap">{say("編輯")}</summary>
                      <Send to={`/categories/${k.code}`} shown={categoryShown(k)} style="min-width:260px;margin-top:8px">
                        <CoaFields id={`cat-${k.code}`} e={editOf(k)} active={{ locked: locked && !!k.active }} narrow />
                        <button type="submit">{say("儲存")}</button>
                      </Send>
                    </details>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <p class="small muted">{say("借方：資產和費用增加記借方；貸方：權益和收入增加記貸方。股東提領、代墊款還款、退款與折讓是抵減科目，方向相反。")}</p>

    </>
  );
};

export const categoriesRoutes = pageRoutes();

categoriesRoutes.get("/categories", async (c) =>
  page(c, say("會計科目"), <CategoriesView {...await loadCategories(c.env.DB)} kind={c.req.query("kind")} inactive={c.req.query("inactive") === "1"} openNew={c.req.query("new") === "1"} />),
);

/** Where a 會計科目 is on the page: the 停用 ones are off the list until asked for */
const listedAt = (code: string, active: boolean) => `/categories${active ? "" : "?inactive=1"}#cat-${code}`;

// What a link from another page goes to, whether it is in use or 停用
categoriesRoutes.get("/categories/:code", async (c) => {
  const cat = await getCategory(c.env.DB, c.req.param("code"));
  if (!cat) throw new LedgerError("找不到這個分類", 404);
  return c.redirect(listedAt(cat.code, !!cat.active), 302);
});

categoriesRoutes.post("/categories", async (c) => {
  const { code, kind, edit } = newCategoryFromForm(await c.req.parseBody());
  await createCategory(c.env.DB, code, kind, edit);
  return c.redirect(listedAt(code, true), 303);
});

categoriesRoutes.post("/categories/:code", async (c) => {
  const code = c.req.param("code");
  const b = await c.req.parseBody();
  const edit = categoryFromForm(b);
  await updateCategory(c.env.DB, code, edit, "user", { decidedOn: shownBy(b) });
  return c.redirect(listedAt(code, edit.active), 303);
});
