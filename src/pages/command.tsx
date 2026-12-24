// The AI 指令 page: a conversation in a centred column with the message box at its foot, the recent conversations at
// its side and the AI that answers it named in its head. The AI's answer shows as Markdown; an attached image shows as a thumbnail and a PDF as a
// link that opens it; a 提案 card stays in place once confirmed, marked as done. A new conversation is a start page: a
// greeting, the message box, the 常用指令 (src/command/presets.ts) under it and the recent conversations under those; /command?preset=<id> opens one with
// that 常用指令's prompt in the message box. The conversation, its turns and its
// files are src/command/conversation.ts's (and files.ts's), sending a message is src/command/run.ts's, and each 提案
// and what confirming it would do now are src/command/proposals.ts's; this module loads them, shows them, and routes
// the messages, the 提案 and the files.
import { raw } from "hono/html";
import type { Child, FC } from "hono/jsx";
import {
  RETENTION_DAYS, deleteConversation, listConversations, loadConversation, turnInConversation,
  type Conversation, type LoadedConversation, type Turn,
} from "../command/conversation";
import { conversationFiles, fileUrl, filesOf, openFile, type StoredFile } from "../command/files";
import { PRESETS, presetById } from "../command/presets";
import { PRIMARY_AIS, type AiProvider } from "../ai/providers";
import { MAX_COMMAND_FILES, MAX_COMMAND_TEXT, retryTurn, startTurn } from "../command/run";
import {
  CARD_FIELDS, PROPOSAL_KINDS, confirmProposal, dismissProposal, getProposal, proposalNow, proposalsNow, proposalsOf,
  type Proposal, type ProposalKind, type ProposalNow, type ProposalResult, type ProposalRow, type ReminderChangeKind, type RuleSwitchKind, type TxnChangeKind,
} from "../command/proposals";
import { NEW_SORT_ORDER, deactivationBlocker, getCategories, type Category } from "../categories";
import { listOf, msg, named, rich, say, sentences, type Label } from "../i18n";
import { reasonInWords } from "../ledger/provenance";
import type { TxnRowData } from "../ledger/query";
import { TXN_FIELDS } from "../ledger/write";
import { HINT_MAX } from "../ai-view";
import { CoaFields, NewCoaFields } from "./categories";
import { ReminderFields } from "./deadlines";
import { UNCATEGORIZED } from "../category-roles";
import { describeRule } from "../rule-conditions";
import { RuleFields } from "./rules";
import { CATEGORIES as DEADLINE_CATEGORIES, type Deadline } from "../deadlines";
import { CATEGORY_LABEL, REPEAT_LABEL, REVIEW_LABEL, STATUS_LABEL } from "../labels";
import { str } from "../lib/form";
import { fileKind, UPLOAD_ACCEPT } from "../lib/upload";
import { bizDate, fmtDateTime, fmtDollars } from "../lib/util";
import { renderMarkdown } from "../lib/markdown";
import { Reason, Send, SendButton } from "../views/send";
import { CategorySelect, Field, Money, PageHead } from "../views/ui";
import { page, pageRoutes, type C } from "./page";

/**
 * The recent conversations at a conversation's side: ＋ 新對話 first, then those last used today (the business date)
 * and the earlier ones, the one open marked.
 */
export const ChatList: FC<{ items: Conversation[]; current?: string; today: string }> = ({ items, current, today }) => {
  const groups = [
    { name: say("今天"), items: items.filter((c) => bizDate(c.updated_at) === today) },
    { name: say("過去 {n} 天", { n: RETENTION_DAYS }), items: items.filter((c) => bizDate(c.updated_at) !== today) },
  ];
  return (
    <nav class="chat-list" aria-label={say("最近的對話")}>
      <a href="/command" class="btn ghost">{say("＋ 新對話")}</a>
      {groups.map((g) => g.items.length > 0 && (
        <>
          <div class="chat-list-hd small muted">{g.name}</div>
          {g.items.map((c) => (
            <a href={`/command/${c.id}`} class={c.id === current ? "on" : ""} aria-current={c.id === current ? "page" : undefined} title={c.title}>
              <span class="t">{c.title}</span>
              <span class="small muted">{fmtDateTime(c.updated_at)}</span>
            </a>
          ))}
        </>
      ))}
      <div class="small muted">{say("對話在最後一次使用後保留 {n} 天。", { n: RETENTION_DAYS })}</div>
    </nav>
  );
};

/** The recent conversations on the start page, under the 常用指令; nothing when there are none yet. */
const Recents: FC<{ items: Conversation[] }> = ({ items }) =>
  items.length ? (
    <section class="recents" aria-label={say("最近的對話")}>
      <div class="recents-hd small muted"><span>{say("最近的對話")}</span><span>{say("最後一次使用後保留 {n} 天", { n: RETENTION_DAYS })}</span></div>
      {items.map((c) => (
        <a href={`/command/${c.id}`}><span class="t">{c.title}</span><span class="small muted">{fmtDateTime(c.updated_at)}</span></a>
      ))}
    </section>
  ) : null;

const Files: FC<{ files: StoredFile[] }> = ({ files }) =>
  files.length ? (
    <div class="chat-files">
      {files.map((f) =>
        fileKind(f.type).preview ? (
          <a href={fileUrl(f)} target="_blank" title={say("檔案 {n}：{name}", { n: f.index, name: f.name })}><img src={fileUrl(f)} alt={f.name} loading="lazy" /></a>
        ) : (
          <a class="chip" href={fileUrl(f)} target="_blank">{fileKind(f.type).label} · {say("檔案 {n}：{name}", { n: f.index, name: f.name })}</a>
        ),
      )}
    </div>
  ) : null;

const Status: FC<{ p: ProposalRow }> = ({ p }) =>
  p.status === "confirmed" ? (
    <span class="chip ok">{say(PROPOSAL_KINDS[p.kind].confirmed)}</span>
  ) : p.status === "dismissed" ? (
    <span class="chip">{say("不要##結果")}</span>
  ) : (
    <span class="chip warn">{say("等你確認")}</span>
  );

const Warnings: FC<{ warnings: string[] }> = ({ warnings }) => <>{warnings.map((w) => <div class="small"><span class="chip warn">{say("注意")}</span>{w}</div>)}</>;

const reminderCategory = (c: string) => named(CATEGORY_LABEL, c);
/** The facts of a card's line in a row, without the empty ones */
const facts = (...f: (string | null | undefined | false | 0)[]) => f.filter(Boolean).join(" · ");

/** Where a confirmed 提案's result is seen, by what it is (PROPOSAL_KINDS' result). */
const RESULT_LINK = {
  transaction: (id: string) => [`/transactions/${id}`, say("看這筆交易")],
  deadline: () => ["/deadlines", say("看提醒事項##連結")],
  category: (code: string) => [`/categories/${code}`, say("看會計科目##連結")],
  rule: (id: string) => [`/rules#rule-${id}`, say("看規則")],
  gl_mapping: () => ["/rules#gl", say("看 GL code 對照")],
} as const satisfies Record<ProposalResult, (id: string) => readonly [string, string]>;

/** What saving a 規則 card does, as the 規則 page says it. */
const REAPPLIES: Label = "確認後會重新套用到還沒確認的交易；已經確認的交易不會變。";

/** A 交易's state in a card's 目前 line, as its page's status chips name it. */
const txnState = (t: Pick<TxnRowData, "status" | "review_status">) => say(t.status === "posted" ? REVIEW_LABEL[t.review_status] : STATUS_LABEL[t.status]);

/** A 提醒事項 as a change card shows it: its title, due date, category and repeat, as they are now. */
const ReminderNow: FC<{ d: Deadline }> = ({ d }) => (
  <div class="small" style="margin-bottom:8px">
    <a href={d.done_at ? "/deadlines" : `/deadlines?category=${d.category}`}>{d.title}</a> · {facts(say("到期日 {date}", { date: d.due_date }), reminderCategory(d.category), d.repeat_months > 0 && say(REPEAT_LABEL[d.repeat_months]), d.done_at && say("已完成"))}
  </div>
);

/** A 交易 as a card shows it: a link to it, its account and amount, and `children` under it; `was` when it is gone. */
const TxnNow: FC<{ txn: TxnRowData | null; was?: string; children?: Child }> = ({ txn, was, children }) =>
  txn ? (
    <div class="small" style="margin-bottom:8px">
      <a href={`/transactions/${txn.id}`}>{txn.txn_date} {txn.payee_raw || say("（無對象）")}</a> · {txn.account_name} · <Money cents={txn.amount_cents} signed />
      {children}
    </div>
  ) : was ? (
    <div class="small muted" style="margin-bottom:8px">{was}</div>
  ) : null;

/** What confirming the card would do now; nothing when it would do nothing (its warnings say why). */
const Would: FC<{ would: string | null }> = ({ would }) => (would ? <div class="small">{say("確認後：{would}", { would })}</div> : null);

/** The open card of kind K: the ProposalNow member that names K. */
type NowOf<K extends ProposalKind> = ProposalNow extends infer N ? (N extends { kind: infer NK } ? (K extends NK ? N : never) : never) : never;

/** What a card's body has to hand besides its 提案: the card's id (its fields' ids start with it) and the 會計科目. */
interface CardContext {
  id: string;
  cats: Category[];
  /** A 會計科目 by its code and name */
  cat: (code: string) => string;
}

/**
 * A kind's card. The shell (the form, its title, the warnings, the button and 不要) is ProposalCard's; a kind gives what
 * differs: `decided`, what a decided 提案 was, in its card's title; `title`, the open card's title after its label (its
 * kind's name when not given); `body`, the 提案's fields and what confirming it would do now; `button`, what its
 * button says. The fields the confirmation reads are the pages' own (`RuleFields`, `CoaFields`, `ReminderFields`,
 * the 新增交易 form's names) or `CARD_FIELDS`.
 */
interface Card<K extends ProposalKind> {
  decided: (d: Extract<Proposal, { kind: K }>, cat: (code: string) => string) => string;
  title?: (n: NowOf<K>) => string;
  body: (n: NowOf<K>, c: CardContext) => Child;
  button: Label | ((n: NowOf<K>) => Label);
}

const kindName = (kind: ProposalKind) => say(PROPOSAL_KINDS[kind].name);

/** 完成, 改回未完成, 延期, 改類別: the 提醒事項 as it is now, and what confirming would do to it (or why nothing). */
const REMINDER_CHANGE_CARD: Card<ReminderChangeKind> = {
  decided: (d) => (d.kind === "reminder_category" ? say("{kind}「{name}」→ {to}", { kind: kindName(d.kind), name: d.title, to: reminderCategory(d.category ?? "") }) : say("{kind}「{name}」", { kind: kindName(d.kind), name: d.title })),
  body: ({ data: r, deadline, would }, { id }) => (
    <>
      {deadline ? <ReminderNow d={deadline} /> : <div class="small muted" style="margin-bottom:8px">{r.title}</div>}
      <Would would={would} />
      {r.kind === "reminder_category" && (
        <Field label={say("改成")} id={`${id}-category`}>
          <select id={`${id}-category`} name={CARD_FIELDS.category}>{DEADLINE_CATEGORIES.map((k) => <option value={k} selected={k === r.category}>{reminderCategory(k)}</option>)}</select>
        </Field>
      )}
    </>
  ),
  button: "確認",
};

/** 啟用 or 停用: the 規則 as it is now, and what confirming would do to it (or why nothing). */
const RULE_SWITCH_CARD: Card<RuleSwitchKind> = {
  decided: (d) => say("{kind}「{name}」", { kind: kindName(d.kind), name: d.was }),
  body: ({ data: r, rule, current, would }) => (
    <>
      <div class="small" style="margin-bottom:8px">
        {rule && current ? rich("<a>規則</a> 目前：{rule}", { a: (x) => <a href={`/rules#rule-${rule.id}`}>{x}</a>, rule: facts(current, rule.active ? say("啟用中") : say("停用中")) }) : <span class="muted">{r.was}</span>}
      </div>
      <Would would={would} />
    </>
  ),
  button: "確認",
};

/** 確認, 修改 or 請 AI 重新分類 a 交易: the 交易 as it is now, and what confirming would do to it (or why nothing). */
const TXN_CHANGE_CARD: Card<TxnChangeKind> = {
  decided: (d) => `${kindName(d.kind)} ${d.was}`,
  body: ({ data: x, txn, would }, { id, cat }) => (
    <>
      <TxnNow txn={txn} was={x.was}>
        {txn && <div class="muted">{say("目前：{value}", { value: facts(cat(txn.effective_category_code), txnState(txn), txn.note && say("{name}：{value}", { name: TXN_FIELDS.note.label, value: txn.note })) })}</div>}
        {x.kind !== "txn_edit" && txn?.ai_reason && <div class="muted">{reasonInWords(txn)}</div>}
      </TxnNow>
      <Would would={would} />
      {x.kind === "txn_edit" && (
        <Field label={say(TXN_FIELDS.note.label)} id={`${id}-note`}><input id={`${id}-note`} type="text" name={CARD_FIELDS.note} value={x.note ?? ""} {...TXN_FIELDS.note.input} /></Field>
      )}
      {x.kind === "txn_reclassify" && (
        <Field label={say("給 AI 的補充說明（選填）")} id={`${id}-hint`}><input id={`${id}-hint`} type="text" name={CARD_FIELDS.hint} value={x.hint ?? ""} maxlength={HINT_MAX} /></Field>
      )}
    </>
  ),
  button: ({ kind }) => ({ txn_confirm: "確認", txn_edit: "確認修改", txn_reclassify: "請 AI 重新分類" } as const)[kind],
};

/** The kinds that share one card: the 提醒事項 changes, 啟用 and 停用, the 交易 changes. */
type Family<K extends ProposalKind> = K extends ReminderChangeKind ? ReminderChangeKind : K extends RuleSwitchKind ? RuleSwitchKind : K extends TxnChangeKind ? TxnChangeKind : K;

/** Each kind's card (or its family's), every kind by type. */
const CARDS: { [K in ProposalKind]: Card<Family<K>> } = {
  owner_paid: {
    decided: (d) => `${kindName(d.kind)} ${d.payee} $${fmtDollars(d.amount_cents)}`,
    title: () => say("新增股東代墊"),
    // As the 新增交易 form takes a 手動交易 (`manualTxnFromForm`), on the 股東代墊 account
    body: ({ data: o, file }, { id, cats }) => (
      <>
        <div class="row">
          <Field label={say(TXN_FIELDS.txn_date.label)} id={`${id}-txn_date`}><input id={`${id}-txn_date`} type="date" name="txn_date" value={o.txn_date} required /></Field>
          <Field label={say("{label}（美元）", { label: TXN_FIELDS.amount.label })} id={`${id}-amount`}><input id={`${id}-amount`} type="text" name="amount" inputmode="decimal" value={fmtDollars(o.amount_cents)} required size={10} /></Field>
          <div class="grow"><Field label={say(TXN_FIELDS.payee.label)} id={`${id}-payee`}><input id={`${id}-payee`} type="text" name="payee" value={o.payee} {...TXN_FIELDS.payee.input} /></Field></div>
        </div>
        <Field label={say("分類")} id={`${id}-category_code`}><CategorySelect id={`${id}-category_code`} cats={cats.filter((c) => c.kind === "expense" || c.kind === "asset")} value={o.category_code} /></Field>
        <Field label={say(TXN_FIELDS.description.label)} id={`${id}-description`}><input id={`${id}-description`} type="text" name="description" value={o.description ?? ""} {...TXN_FIELDS.description.input} /></Field>
        {file && (
          <label class="small row" style="gap:6px">
            <input type="checkbox" name={CARD_FIELDS.attach} value="1" checked />
            {say("把檔案 {n}「{file}」存成收據", { n: file.index, file: file.name })}
          </label>
        )}
      </>
    ),
    button: "確認記帳",
  },
  category: {
    decided: (d, cat) => `${kindName(d.kind)} → ${cat(d.category_code)}`,
    // The confirmation corrects the 分類 as the 交易 is then, so the card follows the 交易 as it is now: its month, and
    // its 分類 after any 調整 made since
    body: ({ data: c, txn, adjust }, { id, cats, cat }) => (
      <>
        <TxnNow txn={txn}>{txn && <div class="muted">{say("目前：{value}", { value: cat(txn.effective_category_code) })}</div>}</TxnNow>
        <Field label={say("改成")} id={`${id}-category_code`}><CategorySelect id={`${id}-category_code`} name={CARD_FIELDS.category_code} cats={cats} value={c.category_code} /></Field>
        <Field label={adjust ? say("{name}（{note}）", { name: TXN_FIELDS.reason.label, note: adjust }) : say("原因")} id={`${id}-reason`}>
          <input id={`${id}-reason`} type="text" name={CARD_FIELDS.reason} value={c.reason} {...TXN_FIELDS.reason.input} required={!!adjust} />
        </Field>
      </>
    ),
    button: "確認修改",
  },
  reminder_add: {
    decided: (d) => say("{kind}「{name}」", { kind: kindName(d.kind), name: d.title }),
    // As the 提醒事項 page's 新增 dialog takes one; one 偵測續約 found says where it came from
    body: ({ data: r }, { id }) => (
      <>
        <ReminderFields id={id} r={r} />
        {r.payee_norm && (
          <div class="small muted">
            {sentences(
              r.reason ? say("偵測續約：{payee}（AI：{reason}）。", { payee: r.payee_norm, reason: r.reason }) : say("偵測續約：{payee}。", { payee: r.payee_norm }),
              say("到期日和說明是系統從扣款紀錄算的；按「不要」之後，偵測續約不會再提這個對象。"),
            )}
          </div>
        )}
      </>
    ),
    button: "確認新增",
  },
  reminder_complete: REMINDER_CHANGE_CARD,
  reminder_reopen: REMINDER_CHANGE_CARD,
  reminder_extend: REMINDER_CHANGE_CARD,
  reminder_category: REMINDER_CHANGE_CARD,
  coa_add: {
    decided: (d) => `${kindName(d.kind)} ${d.code} ${d.name}`,
    // A new 會計科目, as the 會計科目 page's 新增科目 dialog takes it
    body: ({ data: k }, { id }) => (
      <>
        <NewCoaFields id={id} type={k.type} code={k.code} />
        <CoaFields id={id} e={{ name: k.name, description: k.description, irs_ref: k.irs_ref, always_review: k.always_review, active: true, sort_order: NEW_SORT_ORDER }} />
      </>
    ),
    button: "確認新增",
  },
  coa_edit: {
    decided: (d) => `${kindName(d.kind)} ${d.code} ${d.name_was}`,
    title: ({ data: k }) => `${kindName(k.kind)} ${k.code}`,
    // A change to a 會計科目: its edit form, starting from it as it is now, with the proposed changes
    body: ({ data: k, category, edit, would }, { id }) => (
      <>
        <div class="small" style="margin-bottom:8px">
          {category ? <a href={`/categories/${k.code}`}>{k.code}</a> : k.code}
          <span class="muted"> {say("目前：{value}", { value: facts(category?.name ?? k.name_was, category && (category.active ? say("啟用中") : say("停用中"))) })}</span>
        </div>
        <Would would={would} />
        {edit && <CoaFields id={id} e={edit} active={{ locked: !!category?.active && !!deactivationBlocker(category) }} />}
      </>
    ),
    button: "確認修改",
  },
  rule_add: {
    decided: (d, cat) => say("{kind}「{name}」→ {to}", { kind: kindName(d.kind), name: describeRule(d.rule), to: cat(d.rule.category_code) }),
    // A new 規則, in the 規則 page's own form
    body: (now, { id, cats }) => (
      <>
        <div class="small" style="margin-bottom:8px">{say("提案：{rule}", { rule: now.words })}</div>
        <RuleFields cats={cats} opts={now.choices} r={now.data.rule} id={`${id}-rule`} />
        <p class="small muted">{say(REAPPLIES)}</p>
      </>
    ),
    button: "確認新增",
  },
  rule_edit: {
    decided: (d) => say("{kind}「{name}」", { kind: kindName(d.kind), name: d.was }),
    // A change to a 規則: the 規則 page's edit form, starting from the 規則 as it is now, with the proposed changes
    body: ({ data: r, choices, current, edit, would }, { id, cats }) => (
      <>
        <div class="small" style="margin-bottom:8px">
          {current ? rich("<a>規則</a> 目前：{rule}", { a: (x) => <a href={`/rules#rule-${r.rule_id}`}>{x}</a>, rule: current }) : <span class="muted">{r.was}</span>}
        </div>
        <Would would={would} />
        {edit && (
          <>
            <RuleFields cats={cats} opts={choices} r={edit} id={`${id}-rule`} />
            <p class="small muted">{say(REAPPLIES)}</p>
          </>
        )}
      </>
    ),
    button: "確認修改",
  },
  rule_enable: RULE_SWITCH_CARD,
  rule_disable: RULE_SWITCH_CARD,
  rule_gl: {
    decided: (d, cat) => say("{kind}「{name}」→ {to}", { kind: kindName(d.kind), name: d.gl_code, to: d.category_code ? cat(d.category_code) : msg("不對照") }),
    // A GL code 對照, as the 規則 page's table sets it: one 會計科目, or 不對照. The proposed 會計科目 stays a choice even
    // when it was turned off since, so the card sends it and confirming fails as the card warns; without it the browser
    // would send the first option, 不對照, and end a 對照 in place
    body: ({ data: g, txns, mapped, would }, { id, cats }) => (
      <>
        <div class="small" style="margin-bottom:8px">{facts(say("GL code「{gl}」", { gl: g.gl_code }), say("帳上 {n} 筆", { n: txns }), say("目前：{value}", { value: mapped ? msg("對照到 {category}", { category: mapped }) : msg("不對照") }))}</div>
        <Would would={would} />
        <Field label={say("對照到")} id={`${id}-category_code`}>
          <select id={`${id}-category_code`} name={CARD_FIELDS.category_code}>
            <option value="">{say("不對照")}</option>
            {cats
              .filter((k) => (k.active && k.code !== UNCATEGORIZED) || k.code === g.category_code)
              .map((k) => <option value={k.code} selected={k.code === g.category_code}>{k.code} {k.name}</option>)}
          </select>
        </Field>
        <p class="small muted">{sentences(say("GL code 對照命中後標成自動，不直接確認。"), say(REAPPLIES))}</p>
      </>
    ),
    button: "確認",
  },
  txn_confirm: TXN_CHANGE_CARD,
  txn_edit: TXN_CHANGE_CARD,
  txn_reclassify: TXN_CHANGE_CARD,
  receipt: {
    decided: (d) => say("{kind} 檔案 {n} → {txn}", { kind: kindName(d.kind), n: d.file, txn: d.was }),
    // A file of the conversation stored as a 交易's 收據: the 交易 as it is now with its 收據, beside the file, so the
    // owner sees where an invoice goes whatever its text asked for
    body: ({ data: r, txn, file, receipts, would }, { cat }) => (
      <>
        <TxnNow txn={txn} was={r.was}>
          {txn && (
            <div class="muted">
              {facts(
                say("{name}：{value}", { name: msg("分類"), value: cat(txn.effective_category_code) }),
                say("{name}：{value}", { name: msg("收據"), value: receipts.length ? msg("已有 {n} 個（{files}）", { n: receipts.length, files: listOf(receipts.map((x) => x.filename)) }) : msg("還沒有") }),
              )}
            </div>
          )}
        </TxnNow>
        {file && <Files files={[file]} />}
        <Would would={would} />
      </>
    ),
    button: "確認附上",
  },
};

/** Kind `kind`'s card. CARDS has every kind by type; a lookup by a kind known only at run time cannot say which. */
const cardOf = (kind: ProposalKind) => CARDS[kind] as Card<ProposalKind>;

/** What a decided 提案 was, in its card's title. */
export const decidedTitle = (d: Proposal, cat: (code: string) => string): string => cardOf(d.kind).decided(d, cat);

/**
 * A 提案's card. Decided: what it was and how it ended. Open (`now`): a form with the 提案's fields, and what confirming
 * it would do at this moment, as src/command/proposals.ts reads it from the ledger; its kind's card (CARDS) fills it.
 */
export const ProposalCard: FC<{ p: ProposalRow; now?: ProposalNow | null; cats: Category[]; also?: boolean }> = ({ p, now, cats, also }) => {
  const id = `p-${p.id}`;
  const cat = (code: string) => `${code} ${cats.find((c) => c.code === code)?.name ?? ""}`;
  if (p.status !== "open" || !now) {
    const [href, text] = p.result_id ? RESULT_LINK[PROPOSAL_KINDS[p.kind].result](p.result_id) : [];
    return (
      <div class="card proposal" id={id}>
        <div class="hd">
          <span>{p.label} · {decidedTitle(p.data, cat)}</span>
          <Status p={p} />
        </div>
        {href && <div class="small"><a href={href}>{text}</a></div>}
        {p.status === "dismissed" && p.data.kind === "reminder_add" && p.data.payee_norm && <div class="small muted">{say("偵測續約不會再提這個對象（{payee}）。", { payee: p.data.payee_norm })}</div>}
      </div>
    );
  }
  const card = cardOf(now.kind);
  return (
    <Send class="card proposal" id={id} to={`/command/proposals/${p.id}/confirm`} replace={`#${id}`} shown={now.shown} also={also}>
      <div class="hd"><span>{p.label} · {card.title?.(now) ?? kindName(now.kind)}</span><Status p={p} /></div>
      {card.body(now, { id, cats, cat })}
      <Warnings warnings={now.warnings} />
      <div class="row" style="margin-top:8px">
        <button type="submit">{say(typeof card.button === "string" ? card.button : card.button(now))}</button>
        <SendButton to={`/command/proposals/${p.id}/dismiss`} class="ghost">{say("不要")}</SendButton>
      </div>
    </Send>
  );
};

/** A turn, with each of its open 提案 as confirming it would do now (by id). */
type TurnProps = { turn: Turn; cats: Category[]; now: Map<string, ProposalNow>; last?: boolean };

/**
 * The AI's reply. While it answers: its progress, reading itself again after 1.5 seconds (replacing itself), and every 10
 * while a read gets no answer; failed: why, with 重試 on the last turn; done: the answer and the 提案 cards.
 */
export const AiReply: FC<TurnProps> = ({ turn, cats, now, last }) => {
  const id = `turn-${turn.id}`;
  if (turn.status === "running") {
    return (
      <div class="msg msg-ai thinking" id={id} hx-get={`/command/turns/${turn.id}`} hx-trigger="load delay:1500ms, every 10s" hx-swap="outerHTML" aria-live="polite">
        <span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>
        <span class="muted small">{say("{name}（{note}）", { name: turn.progress ? msg("AI 正在處理：{steps}", { steps: turn.progress }) : msg("AI 正在思考…"), note: msg("可以離開這一頁，回來再看") })}</span>
      </div>
    );
  }
  if (turn.status === "failed") {
    return (
      <div class="msg msg-ai" id={id}>
        <span class="chip err">{say("失敗")}</span> <span class="small">{turn.error ?? say("AI 沒有回覆")}</span>
        {last && (
          <Send to={`/command/turns/${turn.id}/retry`} replace={`#${id}`} style="margin-top:6px"><button type="submit" class="ghost">{say("重試")}</button></Send>
        )}
      </div>
    );
  }
  return (
    <div class="msg msg-ai" id={id}>
      {turn.answer ? <div class="md">{raw(renderMarkdown(turn.answer))}</div> : <div class="muted">{say("（AI 沒有回覆文字）")}</div>}
      {turn.proposals.map((p) => <ProposalCard p={p} now={now.get(p.id)} cats={cats} />)}
    </div>
  );
};

/** What takes the place of a reply still awaited when its conversation is gone: it reads itself again no more. */
const NoReply: FC = () => <div class="msg msg-ai muted small">{say("這個對話已經刪除或過期，不會再有回答。")}</div>;

export const TurnView: FC<TurnProps> = (props) => (
  <>
    <div class="msg msg-user">
      {props.turn.user_text && <div class="msg-text">{props.turn.user_text}</div>}
      <Files files={props.turn.files} />
    </div>
    <AiReply {...props} />
  </>
);

/**
 * The 常用指令 of a new conversation, under its message box: each button puts its prompt in the message box and does
 * not send it (public/app.js), so the owner can attach invoices or add details first.
 */
const Presets: FC = () => (
  <section class="presets" aria-label={say("常用指令")}>
    {PRESETS.map((p) => <button type="button" class="ghost" data-prompt={say(p.prompt)}>{say(p.name)}</button>)}
  </section>
);

/**
 * The message box; `text` is what it starts with (a 常用指令's prompt). While a message is on its way the script shows it
 * in the conversation, with `data-wait` under it, and empties the box only once it was taken.
 */
export const Composer: FC<{ conversationId?: string; text?: string }> = ({ conversationId, text }) => {
  const action = conversationId ? `/command/${conversationId}` : "/command";
  return (
    <Send class="composer" to={action} append="#chat" files data-wait={say("AI 正在查資料…")}>
      <Reason />
      {/* One box, as a chat's: the text on top, 附檔案 and 送出 along its foot */}
      <div class="composer-box">
        <textarea name="text" rows={2} maxlength={MAX_COMMAND_TEXT} placeholder={conversationId ? say("接著問，或請 AI 再記一筆…") : say("問帳，或請 AI 記一筆，例如：三月 AWS 一共花了多少？")} aria-label={say("訊息")} autofocus={!conversationId}>{text ?? ""}</textarea>
        <div class="composer-bar">
          <label class="btn ghost" title={say("附發票、收據的照片或 PDF（最多 {n} 個）", { n: MAX_COMMAND_FILES })}>
            {say("＋ 附檔案")}
            <input type="file" name="file" multiple accept={UPLOAD_ACCEPT} hidden />
          </label>
          <span class="small muted composer-files" data-between={say("、")}></span>
          <span class="grow"></span>
          <span class="small muted composer-hint">{say("Enter 送出，Shift+Enter 換行")}</span>
          {/* The arrow is drawn; the button's name is 送出 */}
          <button type="submit" class="send" aria-label={say("送出")} title={say("送出")}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
          </button>
        </div>
      </div>
    </Send>
  );
};

export interface CommandPage {
  /** The conversation asked for; none for a new one */
  id?: string;
  /** The recent conversations */
  list: Conversation[];
  conv: LoadedConversation | null;
  cats: Category[];
  /** Its open 提案 as confirming them would do now, by id */
  now: Map<string, ProposalNow>;
  /** The business date: which conversations were last used today */
  today: string;
  /** What a new conversation's message box starts with: the prompt of the 常用指令 its link named */
  text?: string;
}

/** null when the conversation asked for is not there (any more). */
export async function loadCommand(db: D1Database, id?: string): Promise<CommandPage | null> {
  const [list, conv, cats] = await Promise.all([listConversations(db), id ? loadConversation(db, id) : null, getCategories(db)]);
  if (id && !conv) return null;
  const now = await proposalsNow(db, conv?.turns.flatMap((t) => t.proposals) ?? [], { today: bizDate(), files: conv?.files ?? conversationFiles([]) });
  return { id, list, conv, cats, now, today: bizDate() };
}

export const CommandView: FC<CommandPage> = ({ id, list, conv, cats, now, today, text }) => {
  const turns = conv?.turns ?? [];
  return (
    <>
      <div class={conv && id ? "chat-wrap" : "chat-wrap start"}>
        {conv && id ? (
          <>
          <ChatList items={list} current={id} today={today} />
          <div class="chat-main">
            <PageHead title={conv.conversation.title}>
              <span class="chip" title={say("這個對話用的 AI")}>{PRIMARY_AIS[conv.conversation.provider as AiProvider]?.name ?? conv.conversation.provider}</span>
              <Send to={`/command/${id}/delete`}><button type="submit" class="ghost">{say("刪除這個對話")}</button></Send>
            </PageHead>
            <div id="chat" class="chat" data-files={String(conv.files.all.length)}>
              {turns.map((t, i) => <TurnView turn={t} cats={cats} now={now} last={i === turns.length - 1} />)}
            </div>
            <Composer conversationId={id} />
          </div>
          </>
        ) : (
          // A new conversation: the start page. #chat is where its first message shows until its own page loads
          <div class="chat-main chat-new">
            <div class="chat-hero">
              <h1>{say("今天要處理哪一筆帳？")}</h1>
              <div class="ph-sub">{say("用中文問帳，或叫 AI 幫忙記股東代墊、標股東提領。AI 只會提案，你按確認才會寫入。")}</div>
            </div>
            <div id="chat" class="chat" data-files="0"></div>
            <Composer text={text} />
            <Presets />
            <Recents items={list} />
          </div>
        )}
      </div>
    </>
  );
};

/** A turn as its conversation shows it: whether it is the last one, its 提案 as confirming them would do now. Null once its conversation is gone. */
async function loadTurn(db: D1Database, id: string): Promise<TurnProps | null> {
  const t = await turnInConversation(db, id);
  if (!t) return null;
  const [cats, now] = await Promise.all([getCategories(db), proposalsNow(db, t.turn.proposals, { today: bizDate(), files: t.files })]);
  return { turn: t.turn, cats, now, last: t.last };
}

/** A 提案 card as it is now. */
async function loadProposalCard(db: D1Database, p: ProposalRow) {
  const [cats, now] = await Promise.all([getCategories(db), proposalNow(db, p, { today: bizDate(), files: await filesOf(db, p.conversation_id) })]);
  return { p, cats, now };
}

/** The other open 提案 of a 提案's conversation, by id, each as its card shows it now. */
async function cardsBeside(db: D1Database, id: string): Promise<Map<string, { p: ProposalRow; now: ProposalNow }>> {
  const p = await getProposal(db, id);
  if (!p) return new Map();
  const others = (await proposalsOf(db, { conversation: p.conversation_id })).filter((o) => o.id !== id);
  const now = await proposalsNow(db, others, { today: bizDate(), files: await filesOf(db, p.conversation_id) });
  return new Map(others.flatMap((o) => { const n = now.get(o.id); return n ? [[o.id, { p: o, now: n }]] : []; }));
}

/** A conversation's page, or a new one's with the prompt of the 常用指令 `preset` names (from the list, never the URL). */
const commandPage = async (c: C, id?: string, preset?: string) => {
  const p = await loadCommand(c.env.DB, id);
  if (!p) return c.redirect("/command", 302);
  const asked = presetById(preset);
  return page(c, p.conv ? p.conv.conversation.title : say("AI 指令"), <CommandView {...p} text={asked ? say(asked.prompt) : undefined} />);
};

// Sending a message: it is stored and handed to the background to answer, and the request answers at once. A new
// conversation goes to its own address (the whole page); a follow-up answers with its turn, which htmx adds to the end
// of the conversation and whose reply refreshes itself.
const postMessage = async (c: C, conversationId?: string) => {
  const db = c.env.DB;
  const b = await c.req.parseBody({ all: true });
  const files = ([] as unknown[]).concat(b.file ?? []).filter((f): f is File => f instanceof File && f.size > 0);
  const r = await startTurn(db, c.env.BUCKET, c.env.COMMAND, { conversationId, text: str(b.text as string), files }, bizDate());
  if (!conversationId) return c.redirect(`/command/${r.conversationId}`, 303);
  const t = await loadTurn(db, r.turn.id);
  return c.html(t ? <TurnView {...t} /> : <NoReply />);
};

export const commandRoutes = pageRoutes();

commandRoutes.get("/command", (c) => commandPage(c, undefined, c.req.query("preset")));
commandRoutes.get("/command/files/:conv/:name", async (c) => {
  const obj = await openFile(c.env.DB, c.env.BUCKET, c.req.param("conv"), c.req.param("name"));
  return c.body(obj.body, 200, { "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream", "Content-Disposition": "inline", "X-Content-Type-Options": "nosniff" });
});
commandRoutes.get("/command/:id", (c) => commandPage(c, c.req.param("id")));

// A reply refreshing itself, and 重試: the AI's reply alone
const reply = async (c: C) => {
  const t = await loadTurn(c.env.DB, c.req.param("id")!);
  return c.html(t ? <AiReply {...t} /> : <NoReply />);
};
commandRoutes.get("/command/turns/:id", reply);
commandRoutes.post("/command/turns/:id/retry", async (c) => {
  await retryTurn(c.env.DB, c.env.COMMAND, c.req.param("id"), bizDate());
  return reply(c);
});
commandRoutes.post("/command", (c) => postMessage(c));
commandRoutes.post("/command/:id", (c) => postMessage(c, c.req.param("id")));

// Confirming or dismissing a 提案 answers its card as it is now, which stays in the conversation
// What a card changes, other open cards can be about too (two 提案 on one 交易): those come with the answer as they are now
commandRoutes.post("/command/proposals/:id/confirm", async (c) => {
  const [db, id, b] = [c.env.DB, c.req.param("id"), await c.req.parseBody()];
  const before = await cardsBeside(db, id);
  const p = await confirmProposal(db, c.env.BUCKET, id, b, bizDate(), c.var.ai.classifier);
  const [card, after] = await Promise.all([loadProposalCard(db, p), cardsBeside(db, id)]);
  const moved = [...after.values()].filter((o) => JSON.stringify(o.now) !== JSON.stringify(before.get(o.p.id)?.now));
  return c.html(<><ProposalCard {...card} />{moved.map((o) => <ProposalCard {...o} cats={card.cats} also />)}</>);
});
commandRoutes.post("/command/proposals/:id/dismiss", async (c) => c.html(<ProposalCard {...await loadProposalCard(c.env.DB, await dismissProposal(c.env.DB, c.req.param("id")))} />));
commandRoutes.post("/command/:id/delete", async (c) => {
  await deleteConversation(c.env.DB, c.env.BUCKET, c.req.param("id"));
  return c.redirect("/command", 303);
});
