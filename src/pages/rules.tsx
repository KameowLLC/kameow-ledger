// The 規則 page: the 分類規則 in the order they are matched, their conditions and hits, adding and editing them in a
// dialog, and the GL code 對照 (a 規則 whose only condition is a GL code).
import type { FC } from "hono/jsx";
import { FORM_DEFAULT, UNCATEGORIZED } from "../category-roles";
import { getCategories, type Category } from "../categories";
import { shownBy } from "../lib/audit";
import { str } from "../lib/form";
import { fmtDollars } from "../lib/util";
import { RULE_CONDITIONS, describeConditions, describeRule, ruleChoices, sameValue, type Choice, type Condition, type ConditionKey, type RuleChoices } from "../rule-conditions";
import { GL_RULE_PRIORITY, RULE_FIELDS, activeRules, isGlMapping, listRules, mapGlCode, removeRule, ruleFromForm, ruleShown, saveRule, setRuleActive, type ActiveRules, type Rule, type RuleInput } from "../rules";
import { Send, SendButton } from "../views/send";
import { CategorySelect, Dialog, Field, OpenDialog, PageHead } from "../views/ui";
import { page, pageRoutes } from "./page";

export interface RulesPage {
  cats: Category[];
  rules: Rule[];
  /** The active 規則 as they are matched: which GL code 對照 applies to each GL code */
  active: ActiveRules;
  /** Each condition's choices, from what the ledger holds */
  opts: RuleChoices;
}

export async function loadRules(db: D1Database): Promise<RulesPage> {
  const [cats, rules, active, opts] = await Promise.all([getCategories(db), listRules(db), activeRules(db), ruleChoices(db)]);
  return { cats, rules, active, opts };
}

/** A condition's list: 不限, then the choices; the current value stays even when the ledger no longer has it. */
const OptSelect = ({ id, name, value, items }: { id: string; name: string; value: string | null | undefined; items: Choice[] }) => (
  <select id={id} name={name}>
    <option value="">不限</option>
    {value && !items.some((i) => sameValue(i.value, value)) && <option value={value} selected>{value}</option>}
    {items.map((i) => <option value={i.value} selected={sameValue(i.value, value)}>{i.n == null ? i.name : `${i.name}（${i.n} 筆）`}</option>)}
  </select>
);

/**
 * The fields of the new and the edit 規則 forms (and of the AI 指令's 規則 提案 cards); r fills in a 規則's values. One
 * per condition of RULE_CONDITIONS, laid out by kind: the text boxes, then the lists two to a row with 優先順序 last,
 * then the amounts. `id` prefixes the fields' ids, unique per form on the page.
 */
export const RuleFields = ({ cats, opts, r, id }: { cats: Category[]; opts: RuleChoices; r?: RuleInput; id: string }) => {
  const dollars = (c: number | null | undefined) => (c == null ? "" : fmtDollars(c));
  const TypeSel = ({ name, v, label }: { name: string; v: string | null | undefined; label: string }) => (
    <select name={name} style="max-width:6em" aria-label={label}><option value="contains" selected={v !== "equals"}>包含</option><option value="equals" selected={v === "equals"}>等於</option></select>
  );
  // Two controls under one label, so not a Field: the label names the text box (by id) and the select carries its own
  // name.
  const conds = Object.entries(RULE_CONDITIONS) as [ConditionKey, Condition][];
  const singles = [
    ...conds.flatMap(([k, c]) =>
      c.input.kind === "pick" ? [<Field label={c.input.hint ? `${c.label}（${c.input.hint}）` : c.label} id={`${id}-${c.input.name}`}><OptSelect id={`${id}-${c.input.name}`} name={c.input.name} value={r?.[c.input.name]} items={opts[k]} /></Field>] : [],
    ),
    <Field label={`${RULE_FIELDS.priority.label}（小的先）`} id={`${id}-priority`}><input id={`${id}-priority`} name="priority" value={r ? String(r.priority) : RULE_FIELDS.priority.input.placeholder} {...RULE_FIELDS.priority.input} /></Field>,
  ];
  return (
    <>
      <p class="small muted" style="margin-top:0">條件留空就是不限；有填的全部符合才套用，至少填一項。</p>
      {conds.map(([k, c]) =>
        c.input.kind === "text" && (
          <div class="field">
            <label for={`${id}-${k}`}>{c.label}</label>
            <div class="row" style="flex-wrap:nowrap"><TypeSel name={c.input.type} v={r?.[c.input.type]} label={`${c.label}：包含或等於`} /><input id={`${id}-${k}`} type="text" name={c.input.value} maxlength={c.input.max} placeholder={c.input.placeholder} value={r?.[c.input.value] ?? ""} /></div>
          </div>
        ),
      )}
      {singles.flatMap((f, i) => (i % 2 ? [] : [<div class="row">{f}{singles[i + 1]}</div>]))}
      {conds.map(([, c]) =>
        c.input.kind === "range" && (
          <div class="row">{c.input.bounds.map((b) => <Field label={b.label} id={`${id}-${b.name}`}><input id={`${id}-${b.name}`} type="text" name={b.name} inputmode="decimal" value={dollars(r?.[b.column])} /></Field>)}</div>
        ),
      )}
      <Field label={RULE_FIELDS.category_code.label} id={`${id}-category_code`}><CategorySelect id={`${id}-category_code`} cats={cats} value={r?.category_code ?? FORM_DEFAULT} /></Field>
      <div class="field"><label><input type="checkbox" name="auto_confirm" value="1" checked={r ? !!r.auto_confirm : true} /> 命中後直接確認</label></div>
    </>
  );
};

/** openNew: open the new 規則 dialog on load. */
export const RulesView: FC<RulesPage & { openNew: boolean }> = ({ cats, rules, active, opts, openNew }) => {
  const name = (code: string) => cats.find((k) => k.code === code)?.name ?? "";
  const choices = cats.filter((k) => k.active && k.code !== UNCATEGORIZED);
  return (
    <>
      <PageHead title="分類規則" sub="依優先順序比對，第一條符合的生效。沒有規則符合的交易才會問 AI。">
        <OpenDialog target="dlg-rule">＋ 新增規則</OpenDialog>
      </PageHead>
      <Dialog id="dlg-rule" title="新增規則" action="/rules" open={openNew}>
        <RuleFields cats={cats} opts={opts} id="rule-new" />
      </Dialog>
      <div class="tablewrap">
        <table class="cards">
          <thead><tr><th>優先</th><th>條件</th><th>分類</th><th class="num">命中</th><th>狀態</th><th></th></tr></thead>
          <tbody>
            {rules.length === 0 && <tr><td colspan={6} class="muted">還沒有規則。在待確認頁勾「這個對象以後都這樣分」會自動建立。</td></tr>}
            {rules.map((r) => {
              const conds = describeConditions(r, opts);
              return (
                <tr id={`rule-${r.id}`} class={r.active ? undefined : "off"}>
                  <td>{r.priority}</td>
                  <td>
                    {conds.map((x, i) => <>{i > 0 && <span class="muted">，且 </span>}<strong>{x}</strong></>)}
                    <div class="small muted">{isGlMapping(r) && "GL code 對照・"}{r.auto_confirm ? "直接確認" : "標成自動"}</div>
                  </td>
                  <td>{r.category_code} {name(r.category_code)}</td>
                  <td class="num">{r.hit_count} 筆</td>
                  <td>{r.active ? <span class="chip ok">啟用</span> : <span class="chip">停用</span>}</td>
                  <td>
                    <div class="row" style="flex-wrap:nowrap">
                      <OpenDialog target={`dlg-rule-${r.id}`} ghost>編輯</OpenDialog>
                      <Send to={`/rules/${r.id}/active`} shown={ruleShown(r)}>
                        <input type="hidden" name="active" value={r.active ? "0" : "1"} />
                        <button class="ghost" type="submit">{r.active ? "停用" : "啟用"}</button>
                      </Send>
                    </div>
                    <Dialog
                      id={`dlg-rule-${r.id}`} title="編輯規則" action={`/rules/${r.id}`} submit="儲存" shown={ruleShown(r)}
                      also={<SendButton to={`/rules/${r.id}/delete`} class="danger" confirm={`確定刪除「${describeRule(r, opts)}」這條規則？已經分好的交易不會變。`}>刪除這條規則</SendButton>}
                    >
                      <RuleFields cats={cats} opts={opts} r={r} id={`rule-${r.id}`} />
                      {isGlMapping(r) && <p class="small muted">這條是 GL code 對照：加上其他條件就變成一般規則，下方對照表的這個 GL code 會改成「不對照」。</p>}
                      <p class="small muted">已命中 {r.hit_count} 次。改完會重新套用到還沒確認的交易；已經確認的交易不會變。</p>
                    </Dialog>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <h2 id="gl" style="margin-top:28px">GL code 對照</h2>
      <p class="small muted">
        Mercury 交易上的 GL code，每個選一個科目就建立一條規則（優先順序 {GL_RULE_PRIORITY}，排在一般規則後面；命中後標成自動，不直接確認）。
        Mercury 的 GL code 可能是它自己的模型猜的，所以針對特定對象的規則會先生效。選「不對照」會停用那條規則。
      </p>
      <div class="tablewrap">
        <table class="cards">
          <thead><tr><th>GL code</th><th class="num">交易</th><th>對照科目</th></tr></thead>
          <tbody>
            {opts.gl_code.length === 0 && <tr><td colspan={3} class="muted">帳上的 Mercury 交易還沒有 GL code。</td></tr>}
            {opts.gl_code.map((g) => {
              const cur = active.glMapping(g.value);
              return (
                <tr>
                  <td>{g.value}</td>
                  <td class="num">{g.n} 筆</td>
                  <td>
                    <Send to="/rules/gl" shown={{ category_code: cur?.category_code ?? null }}>
                      <input type="hidden" name="gl_code" value={g.value} />
                      <div class="row" style="flex-wrap:nowrap">
                        <select name="category_code" aria-label={`${g.value} 對照的科目`}>
                          <option value="">不對照</option>
                          {choices.map((k) => <option value={k.code} selected={cur?.category_code === k.code}>{k.code} {k.name}</option>)}
                        </select>
                        <button class="ghost" type="submit">儲存</button>
                      </div>
                    </Send>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <p class="small muted">科目在 <a href="/categories">會計科目</a> 頁修改。</p>
    </>
  );
};

export const rulesRoutes = pageRoutes();

rulesRoutes.get("/rules", async (c) => page(c, "規則", <RulesView {...await loadRules(c.env.DB)} openNew={c.req.query("new") === "1"} />));

rulesRoutes.post("/rules", async (c) => {
  await saveRule(c.env.DB, ruleFromForm(await c.req.parseBody()));
  return c.redirect("/rules", 303);
});
// GL code 對照: 不對照 (no 會計科目) turns its 規則 off
rulesRoutes.post("/rules/gl", async (c) => {
  const b = await c.req.parseBody();
  await mapGlCode(c.env.DB, str(b.gl_code), str(b.category_code) || null, { decidedOn: shownBy(b) });
  return c.redirect("/rules", 303);
});
// Editing a 規則 applies it again to the 交易 not yet confirmed; confirmed ones stay as they are
rulesRoutes.post("/rules/:id", async (c) => {
  const b = await c.req.parseBody();
  await saveRule(c.env.DB, ruleFromForm(b), c.req.param("id"), { decidedOn: shownBy(b) });
  return c.redirect("/rules", 303);
});
rulesRoutes.post("/rules/:id/delete", async (c) => {
  await removeRule(c.env.DB, c.req.param("id"), { decidedOn: shownBy(await c.req.parseBody()) });
  return c.redirect("/rules", 303);
});
// 停用 and 啟用: the button says which, so pressed on two pages it does the same twice
rulesRoutes.post("/rules/:id/active", async (c) => {
  const b = await c.req.parseBody();
  await setRuleActive(c.env.DB, c.req.param("id"), str(b.active) === "1", undefined, { decidedOn: shownBy(b) });
  return c.redirect("/rules", 303);
});
