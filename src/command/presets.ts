// The 常用指令: fixed prompts for everyday jobs in the AI 指令. The AI 指令 page offers each as a button that puts its
// prompt in the message box (not sent, so the owner can attach invoices or add details first), and
// /command?preset=<id> opens a new conversation with it filled in, so another page can link to one.
// The text always comes from this list, never from a URL: an id names an entry, and an unknown id is ignored.
// Each entry asks only for what the AI 指令 can do (its tools in tools.ts, its 提案 in proposals.ts).

export interface Preset {
  /** Its name in a link: /command?preset=<id> */
  id: string;
  /** The button's text */
  name: string;
  /** What goes into the message box */
  prompt: string;
}

export const PRESETS: readonly Preset[] = [
  {
    id: "recurring-charges",
    name: "週期性扣款檢查",
    prompt:
      "做一次週期性扣款檢查：列出金額變了、新的、停了和重複扣款的項目（對象、帳戶、日期、金額、交易 id），每一項說明可能的原因和我該怎麼處理；" +
      "沒有發現就告訴我檢查了幾個。最後附上每月訂閱的合計。",
  },
  {
    id: "owner-paid",
    name: "記股東代墊（附發票）",
    prompt: "附上的發票是我用個人的錢（個人卡或現金）替公司付的，請幫我提案記股東代墊：照發票讀日期、金額、店家，建議分類；看不清楚的地方先問我。",
  },
  {
    id: "invoices",
    name: "分類發票",
    prompt:
      "附上的發票請一張一張處理：先照日期、對象和金額找帳上已經同步、還沒有收據的交易；找到的話提案把發票存成那筆交易的收據，分類不對再提案改分類。" +
      "找不到對得上的交易就先問我是不是用個人的錢付的，是的話再提案記股東代墊。看不清楚或對不太上的地方先問我。",
  },
  {
    id: "missing-receipts",
    name: "列出還沒有收據的支出",
    prompt: "列出今年還沒有收據的支出（已入帳的流出），用表格列日期、對象、金額、分類，金額大的在前。",
  },
  {
    id: "month-pl",
    name: "本月損益",
    prompt: "算本月到今天為止的損益：收入和費用依分類列出、淨利多少；還有待分類或待確認的交易的話一起提醒我。",
  },
  {
    id: "new-reminder",
    name: "新增提醒事項",
    prompt: "幫我提案新增一個提醒事項（項目、到期日、類別、會不會每月／每季／每年重複；資料不夠先問我）：",
  },
  {
    id: "new-category",
    name: "新增會計科目",
    prompt: "幫我提案新增一個會計科目（類型、代碼、名稱、說明、IRS 對應；先看現有的科目，資料不夠先問我）：",
  },
  {
    id: "detect-renewals",
    name: "偵測續約",
    prompt:
      "從交易紀錄偵測一年或一季一次的續約和規費（例如註冊代理人、網域、商業保險、州政府規費）：看近 13 個月不常發生的支出，" +
      "判斷哪些會再發生，每一個提案新增提醒事項，並說明依據。我按「不要」的對象，之後就不會再提。",
  },
];

/** The 常用指令 an id names; null for none or an unknown one. */
export const presetById = (id: string | undefined): Preset | null => PRESETS.find((p) => p.id === id) ?? null;
