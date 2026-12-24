// The archive of a closed month (關帳封存): its CSV files, and the two places they go when the month is closed.
// - R2, under archives/YYYY-MM/ (storeArchive), whether or not email is set up. Reports are computed live and a closed
//   month cannot change, so these files are the month's snapshot. Closing the month again after an unlock overwrites
//   them: the latest close wins.
// - The archive email (關帳封存信, sendArchiveEmail): the month's profit and loss and month-end book balances, with the
//   same files attached. December adds the year's profit and loss, transactions and owner dealings (Form 5472), the
//   year's data for the accountant. A sent email is a record kept apart from the system.
// Both take their files from buildArchiveMail, so the stored files and the attachments cannot drift apart.
import { conditionBegins, conditionEnded, conditionHolds } from "./alerts";
import { ownerMailer, renderEmail, siteLink, type MailResult, type Section } from "./email";
import type { Env } from "./env";
import { listAccounts } from "./ledger/accounts";
import { isLocked, unclosedPeriods } from "./ledger/periods";
import { postedBetween } from "./ledger/query";
import { getSettings, orgName } from "./settings";
import { LedgerError } from "./lib/errors";
import { fmtMoney } from "./lib/util";
import { ownerCsvRows, pnlCsvRows, toCsv, txnCsvRows } from "./reports/csv";
import { monthRange, reportLink } from "./reports/period";
import { buildOwner5472, buildReport, type Report } from "./reports/report";

export interface ArchiveMail {
  subject: string;
  text: string;
  html: string;
  attachments: { filename: string; content: string }[];
}

const pnlLines = (r: Report) => [
  `收入 ${fmtMoney(r.totals.income_cents)}、費用 ${fmtMoney(r.totals.expense_cents)}、淨利 ${fmtMoney(r.totals.net_cents)}`,
  ...r.income.map((l) => `收入｜${l.code} ${l.name}：${fmtMoney(l.cents)}（${l.count} 筆）`),
  ...r.expenses.map((l) => `費用｜${l.code} ${l.name}：${fmtMoney(l.cents)}（${l.count} 筆）`),
  ...(r.capex_cents ? [`資本支出（不計入費用）：${fmtMoney(r.capex_cents)}`] : []),
  ...(r.uncategorized.count ? [`待分類 ${r.uncategorized.count} 筆 ${fmtMoney(r.uncategorized.cents)}，沒算進損益`] : []),
];

export async function buildArchiveMail(db: D1Database, period: string, siteUrl = ""): Promise<ArchiveMail> {
  const range = monthRange(period);
  if (!range) throw new LedgerError("月份格式不對");
  const [from, to] = range;
  const year = period.slice(0, 4);
  const [settings, report, txns, balances] = await Promise.all([
    getSettings(db),
    buildReport(db, from, to),
    postedBetween(db, from, to),
    listAccounts(db, { asOf: to }),
  ]);
  const attachments = [
    { filename: `transactions-${period}.csv`, content: toCsv(txnCsvRows(txns)) },
    { filename: `pnl-${period}.csv`, content: toCsv(pnlCsvRows(report)) },
  ];
  const sections: Section[] = [
    { title: `${period} 損益（${txns.length} 筆已入帳交易）`, lines: pnlLines(report) },
    { title: `${to} 帳上餘額`, lines: balances.filter((b) => b.active || b.book_cents).map((b) => `${b.name}：${fmtMoney(b.book_cents)}`) },
  ];

  if (period.endsWith("-12")) {
    const [yFrom, yTo] = [`${year}-01-01`, `${year}-12-31`];
    const [yReport, owner, yTxns, unclosed] = await Promise.all([
      buildReport(db, yFrom, yTo),
      buildOwner5472(db, yFrom, yTo),
      postedBetween(db, yFrom, yTo),
      unclosedPeriods(db, { from: `${year}-01`, to: `${year}-12` }),
    ]);
    sections.push({
      title: `${year} 全年損益`,
      lines: [
        ...(unclosed.length ? [`注意：${unclosed.join("、")} 還沒關帳，全年數字可能還會變。全部關完後到關帳頁重寄 12 月的封存信`] : []),
        ...pnlLines(yReport),
      ],
    });
    sections.push({
      title: `${year} 股東往來（Form 5472 用）`,
      lines: [
        `股東注資 ${fmtMoney(owner.contribution_cents)}、股東提領 ${fmtMoney(owner.distribution_cents)}`,
        `股東借款：借入 ${fmtMoney(owner.loan_in_cents)}、還出 ${fmtMoney(owner.loan_out_cents)}`,
        `股東代墊的費用 ${fmtMoney(owner.owner_paid_cents)}、代墊款還款 ${fmtMoney(owner.reimbursement_cents)}`,
        "系統只列數字，該填在表上的哪一格由會計師判斷",
      ],
    });
    attachments.push(
      { filename: `transactions-${year}.csv`, content: toCsv(txnCsvRows(yTxns)) },
      { filename: `pnl-${year}.csv`, content: toCsv(pnlCsvRows(yReport)) },
      { filename: `owner-5472-${year}.csv`, content: toCsv(ownerCsvRows(owner)) },
    );
  }
  sections.push({ title: "附件", lines: attachments.map((a) => a.filename) });

  const subject = `${orgName(settings)}：${period} 已關帳${period.endsWith("-12") ? `（含 ${year} 全年資料）` : ""}`;
  return { subject, ...renderEmail(sections, { label: "在帳本裡看這個月的報表", url: siteLink(siteUrl, reportLink(from, to)) }), attachments };
}

export interface ArchiveSendStats extends MailResult<"sent" | "not_configured" | "off" | "not_locked"> {
  period: string;
}

/** 寄封存信。只寄已經關帳的月份；force = 關帳頁的「寄封存信」按鈕，不看設定。 */
export async function sendArchiveEmail(env: Env, period: string, force = false): Promise<ArchiveSendStats> {
  const send = ownerMailer(env);
  if (!send) return { sent: false, reason: "not_configured", period };
  const db = env.DB;
  if (!force && !(await getSettings(db)).archive_email) return { sent: false, reason: "off", period };
  if (!(await isLocked(db, period))) return { sent: false, reason: "not_locked", period };
  const mail = await buildArchiveMail(db, period, env.SITE_URL);
  await send(mail);
  return { sent: true, reason: "sent", period, subject: mail.subject };
}

export interface ArchiveStoreStats {
  period: string;
  /** How many files were written */
  files: number;
  keys: string[];
  /** How many months' folders could not be written; each has an archive_not_stored alert naming the month */
  failed: number;
}

/** The months whose folders closing this one writes: its own and, when December of its year is closed, December's, whose year files cover it. */
async function foldersOf(db: D1Database, period: string): Promise<string[]> {
  const december = `${period.slice(0, 4)}-12`;
  return period !== december && (await isLocked(db, december)) ? [period, december] : [period];
}

/** What a month's archive_not_stored 警示 says */
const notStored = (period: string, why: string) => `${period} 的關帳封存檔沒有存進 R2（${why}）。解除這個月再關一次就會重存。`;

/**
 * The files a month owes from the moment it is closed, for the batch that closes it (lockPeriod): the archive_not_stored
 * 警示 of each folder, which storeArchive ends.
 */
export const archiveOwed = async (db: D1Database, period: string): Promise<D1PreparedStatement> =>
  conditionBegins(db, "archive_not_stored", new Map((await foldersOf(db, period)).map((p) => [p, notStored(p, "關帳時沒有存完")])));

/**
 * Stores a closed month's archive files (the archive email's attachments) in R2, overwriting what an earlier close of
 * the same month stored. A month always gets the same file names, so nothing from an earlier close is left behind.
 * When December of the same year is already closed, its folder is written again too: its year files cover this month.
 *
 * A month's archive_not_stored 警示 (its ref is the month) is open from its close (archiveOwed) until a store of that
 * same month succeeds. A failure is written on it and not thrown: the job-level 警示 would be resolved by the next
 * month's successful store, and would not say which month to close again.
 */
export async function storeArchive(env: Env, period: string): Promise<ArchiveStoreStats> {
  const db = env.DB;
  if (!(await isLocked(db, period))) throw new LedgerError(`${period} 還沒關帳，不存封存檔`);
  const keys: string[] = [];
  let failed = 0;
  for (const p of await foldersOf(db, period)) {
    try {
      for (const file of (await buildArchiveMail(db, p)).attachments) {
        const key = `archives/${p}/${file.filename}`;
        await env.BUCKET.put(key, file.content, { httpMetadata: { contentType: "text/csv; charset=utf-8" } });
        keys.push(key);
      }
      await conditionEnded(db, "archive_not_stored", p);
    } catch (e) {
      failed++;
      const reason = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      await conditionHolds(db, "archive_not_stored", p, notStored(p, reason));
    }
  }
  return { period, files: keys.length, keys, failed };
}
