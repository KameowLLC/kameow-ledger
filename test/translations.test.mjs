// Whether each language's texts (src/i18n/*.ts) can stand where the code says them, and are written the way that language
// is. The types see to it that none is missing; this reads what they say: the values, figures and names in them, what
// they call a page or a button, their characters and punctuation, and words of another region. It cannot see a wrong
// meaning: read a new translation on its page.
//
// A job of its own in CI, and a part of make check. It needs Node alone (22.18, the first 22 that reads TypeScript, or
// later), nothing installed:
//   node --test test/translations.test.mjs
//   node --test --test-name-pattern="^ja:" test/translations.test.mjs
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";

const DIR = new URL("../src/i18n/", import.meta.url);
/** Each language's texts, by the text in the code */
const CATALOGUES = Object.fromEntries(
  await Promise.all(readdirSync(DIR).map(async (file) => [file.replace(".ts", ""), Object.values(await import(new URL(file, DIR)))[0]])),
);
const ENGLISH = CATALOGUES.en;
const KEYS = Object.keys(ENGLISH);

/** The characters between two codes of an old two-byte character set: what one region writes, and no other */
function charset(name, first, last, second = 0x40) {
  const found = new Set();
  for (let code = first; code <= last; code++) if ((code & 255) >= second) found.add(new TextDecoder(name).decode(new Uint8Array([code >> 8, code & 255])));
  return found;
}
/** One of these words by itself, not a part of one with a hyphen (\b would take the é of a word for its end) */
const word = (...any) => new RegExp(`(?<![\\p{L}-])(?:${any.join("|")})(?!\\p{L})`, "iu");
/** What is wrong and what is right, in pairs: "帐 账, 软体 软件" */
const say = (pairs) => pairs.split(",").map((pair) => pair.trim().split(" ")).map(([not, but]) => [new RegExp(not, "u"), but]);
/** The same for a language with spaces between its words, each only by itself: "ficheros?: archivo, montos?: importe" */
const words = (pairs) => pairs.split(",").map((pair) => pair.trim().split(": ")).map(([not, but]) => [word(not), but]);
const JAPANESE = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー";

/**
 * How each language is written here.
 * marks: its quotation marks and apostrophes; han: the Chinese characters it has; wide: its punctuation is full width;
 * names: what it calls a name that the Chinese texts have in Latin letters; latin: the words in Latin letters it has
 * besides those, for one with letters of its own; same: its texts that are just the English ones, for one without;
 * wrong: what is not written so here, and what is.
 */
const LANGUAGES = {
  en: {
    marks: "“”'",
    wrong: words(`AI commands?: AI assistant, (?:re|un)?classif\\p{L}+: categorize, tick(?:s|ed|ing)?: check, by hand: manually, any more: anymore,
      (?:re)?categoris\\p{L}+: categorize, cancell(?:ed|ing): canceled, licences?: license, cheques?: check`),
  },

  // Mainland China. GB 2312 has the simplified characters alone
  "zh-Hans": {
    marks: "“”", wide: true, han: charset("gbk", 0xb0a1, 0xf7fe, 0xa1), latin: [],
    wrong: [
      // The words of Taiwan
      ...say(`帐 账, 软体 软件, 档案 文件, 设定 设置, 登入 登录, 信箱 邮箱, 连结 链接, 网路 网络, 网域 域名, 预设 默认, 重新整理 刷新, 储存 保存, 讯息 消息,
        资讯 信息, 透过 通过, 汇出 导出, 汇入 导入, 伺服器 服务器, 程式 程序, 排程 定时任务, 资料库 数据库, 使用者 用户, 支援 支持, 搜寻 搜索, 纪录 记录, 萤幕 屏幕,
        列印 打印, 云端 云, 立刻 立即, 寄 发送, 关键字 关键词, 自订 自定义, 套用 应用, 画面 页面, 栏位 字段, 位元组 字节, 物件 对象, 签章 签名, 金钥 密钥, 逾时 超时,
        即时 实时, 信心度 置信度, 门槛 阈值, 提案 建议, 解除关账 取消关账, 规费 行政收费, 税捐 税费, 净利(?!率|润) 净利润, 股利 股息, 配息 票息, 代垫 垫付, 提领 提款,
        拨款 提现, 签账卡 借记卡, 薪资 工资, 厂商 供应商, 回馈 返现, (?<!现)金流 支付, 接案 自由职业`),
      ...say("执照税 许可税, 结账 关账, 预警 告警"),
      [/\p{Script=Han}[A-Za-z0-9]|[A-Za-z0-9]\p{Script=Han}/u, "a space goes between a Chinese character and a letter or a figure"],
    ],
  },

  // The first level of JIS X 0208 has the characters of everyday Japanese
  ja: {
    marks: "「」", wide: true, han: charset("shift_jis", 0x889f, 0x9872), latin: ["D.C", "GL", "code"],
    names: { token: "トークン", bytes: "バイト" },
    wrong: [
      // The words of Chinese bookkeeping
      ...say(`会計科目 勘定科目, 関帳 締め, 対帳 残高照合, 入帳 計上, 帳戸 口座, 余額 残高, 優先順序 優先順位, 手続費 手数料, 信用カード クレジットカード, 発票 請求書,
        年報 年次報告書, 続約 契約更新, 確認済み 確定済み, 経費率 費用率, 信頼度 確信度, 資本的支出 資産計上した支出, オーナー分配 オーナーへの分配, 今月これまで 今月の累計,
        呼び名 ニックネーム, 最終支払日 前回の支払日, 帳簿作業 記帳, を取消(?!済|し) を取り消す, 取引内容 摘要, 設定元 分類方法, Stripeの?口座 Stripeアカウント`),
      [/[，．]/, "、 and 。"], [/(?:だ|である)。/, "です or ます"], [/あなた/, "leave it out"],
      [/ユーザ(?!ー)|サーバ(?!ー)|フォルダ(?!ー)/, "with ー at its end"], [/下さい/, "ください"], [/出来/, "でき"], [/全て/, "すべて"], [/又は/, "または"], [/及び/, "および"],
      [new RegExp(`[${JAPANESE}、。」）] [A-Za-z0-9{]|[A-Za-z0-9}] [${JAPANESE}「（]`, "u"), "no space goes between Japanese and a letter, a figure or a value"],
    ],
  },

  // A bracket follows its word with no space
  ko: {
    marks: "‘’", spaced: false, latin: ["D.C"],
    names: { token: "토큰", bytes: "바이트" },
    wrong: [
      [/[가-힣}] \(/, "no space before ("], [/당신|귀하/, "leave it out"], [/하세요|십시오/, "해 주세요"], [/에 의해|되어지|보여지/, "who does it, in the active"],
      [/주주/, "소유주"], [/Stripe 계좌/, "Stripe 계정"], [/(?:거래|결제) 기록/, "내역"], [/현재까지/, "누계"], [/번 행/, "라인 …"], [/컬럼비아/, "워싱턴 D.C."],
      [/불확실/, "신뢰도 낮음"], [/보관 (?:메일|파일)/, "마감 자료"], [/떠나/, "다른 페이지로 이동"],
      [/비밀 ?키/, "시크릿"], [/사용 (?:시작|중지)/, "활성화, 비활성화"], [/은행 대사/, "잔액 대조"], [/어시스턴트/, "도우미"], [/대여/, "차입"], [/임박/, "다가오는"], [/벌금/, "가산세"],
      [/\}’?(?:을|를|이|가|은|는|과|와|로|으로)(?![가-힣(])/, "a value can end either way: 을(를), 이(가), (으)로"],
    ],
  },

  es: {
    marks: "“”", names: { AI: "IA" },
    same: ["{label} (USD)", "Manual", "No", "Error"],
    wrong: [
      [/(?<!\p{L}|Google )AI(?!\p{L}| settings)/u, "IA"],
      [/^[^¿]*\?/, "¿ at the start of the question"], [/^[^¡]*!/, "¡ at its start"],
      ...words(`usted(?:es)?|vosotros|vuestr[oa]s?: tú, ordenador(?:es)?: computadora, ficheros?: archivo, reportes?: informe, importes?: monto, recibos?: comprobante,
        (?<!\\{)balance(?!\\}): saldo, poste(?:ar|ad[oa]s?): contabilizar, remover: quitar, puls(?:ar|a|e)|presion(?:ar|a|e): hacer clic, deshabilita(?:r|d[oa]s?): desactivar,
        periodos?: período, los libros: la contabilidad, liquida(?:r|ci(?:ón|ones)): transferencia, movimientos? de saldo: transacción de saldo, cuotas? estatal(?:es)?: tarifa estatal,
        inversi(?:ón|ones) (?:de capital|en activos fijos): gastos de capital, presentar los impuestos: presentar la declaración de impuestos, valorar: evaluar,
        asesor(?:es)? contables?: contador, aportaci(?:ón|ones): aporte`),
    ],
  },

  "pt-BR": {
    marks: "“”", names: { AI: "IA" },
    same: ["Status", "Backup", "Manual", "Backup: {status}"],
    wrong: [
      [/(?<!\p{L}|Google )AI(?!\p{L}| settings)/u, "IA"],
      // The words of Portugal
      ...words(`ficheiros?: arquivo, utilizador(?:es)?: usuário, ecrãs?: tela, palavras?-passe: senha, guard(?:ar|e|ad[oa]s?): salvar, registos?: registro, contactos?: contato,
        factos?: fato, facturas?: fatura, equipas?: equipe, est(?:á|ão) a \\p{L}+r: está …ndo, tu|teus?|tuas?: você, eliminar: excluir, descarregar: baixar, carregar: enviar,
        definições: configurações, separador(?:es)?: aba, telemóve(?:l|is): celular, subscriç(?:ão|ões): assinatura, contabilístic[oa]s?: contábil, montantes?: valor,
        sítios?: site, iniciar sessão: fazer login`),
      ...words(`(?:d|n|pel)o Stripe: da Stripe, (?:d|n|pel)o Mercury: da Mercury, ano até hoje: acumulado do ano, (?:linha do|referência no) IRS: linha no formulário do IRS, nos livros: na contabilidade,
        reconciliaç(?:ão|ões): conciliação, disputas?: contestação, postad[oa]s?: efetivada, balanços?: saldo, recibos?: comprovante, lucro líquido: resultado líquido, estend(?:er|id[oa]s?): prorrogar, [dn]?o DRE: a DRE,
        bens de capital: gastos de capital`),
    ],
  },

  fr: {
    marks: "«»’", names: { AI: "IA", bytes: "octets", KB: "ko", MB: "Mo", token: "jeton", Enter: "Entrée", Shift: "Maj" },
    same: [
      "Transactions", "Note", "Source", "Description", "Message", "net {amount}", "Date", "Date (MT)", "Page {n}", "Action", "Actions", "Type", "Conditions",
      "{label}, code {hint}",
    ],
    wrong: [
      [/(?<!\p{L}|Google )AI(?!\p{L}| settings)/u, "IA"],
      [/(?<!\u00a0)[:;?!»%]|«(?!\u00a0)/, "a no-break space (\\u00a0) goes before : ; ? ! » % and after «"],
      ...words(`tu|ton|tes|toi: vous, emails?|mails?|courriels?: e-mail, téléverse[rz]: importer, compagnies?: société, transferts?: virement, contributions?: apport,
        réconciliations?: rapprochement, fermetures?: clôture, en comptabilité: enregistré, services professionnels: honoraires, mois à date: mois en cours,
        contreparties?: tiers, ajustée en: reclassée en`),
    ],
  },

  de: {
    marks: "„“", names: { AI: "KI", Enter: "Eingabetaste", Shift: "Umschalt" },
    same: [
      "Jan", "Feb", "Apr", "Jun", "Jul", "Aug", "Sep", "Nov", "Status", "Filter", "Filter ({n})", "Details", "Name", "Bank", "System",
      "{label} (USD)", "{label} (optional)",
    ],
    wrong: [
      [/(?<!\p{L}|Google )AI(?!\p{L}| settings)/u, "KI"],
      [/(?<![\p{L}-])(?:Email|EMail|eMail|E-mail)/u, "E-Mail"],
      ...words(`du|dich|dir|dein\\p{L}*: Sie, Partner: Zahlungspartner, Zahlungszweck: Verwendungszweck, Währungsumtausch: Währungsumrechnung, Organisationskosten: Gründungskosten,
        Umsatzsteuer|Verkaufssteuer: Sales Tax, registrierte[rn]? Vertreter: Registered Agent, Webseiten?: Website, verschickt: gesendet, Jänner: Januar, heuer: dieses Jahr,
        allfällig\\p{L}*: etwaig, Offerten?: Angebot, schliess\\p{L}*: schließen, gemäss: gemäß, Grössen?: Größe,
        Gegenpartei(?:en)?: Zahlungspartner, Betriebseinnahmen: Umsatzerlöse, Bürokosten: Bürobedarf, JJJJ: YYYY, ausstehend\\p{L}*: vorgemerkt`),
    ],
  },
};

const bare = (key) => key.split("##")[0];
/** Without its values and elements, for what looks at its words */
const plain = (text) => bare(text).replace(/\{[^}]*\}|<\/?\w+>/g, " ");
const all = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[1] ?? m[0]);
const count = (text, mark) => text.split(mark).length - 1;
const inOrder = (names) => names.sort((a, b) => a.localeCompare(b)).join(" ");
const latin = (text) => all(plain(text), /[A-Za-z][\w./-]*\w/g);
const figures = (text) => all(plain(text), /\d+(?:[,.]\d+)*/g);
/** What Chinese says in words where another language can have a figure: 一筆, 每個, 整年, 本月 (from its first day) */
const IN_WORDS = { 1: /[一每整本]/, 2: /[二兩]/, 3: /三/ };
/** A name without what a page puts into it, as src/i18n.ts has it: 確認全部有把握的（{n} 筆） */
const title = (name) => bare(name).replace(/ ?[（(][^（）()]*\{[^（）()]*[）)]| \{[^}]*\}$/g, "");

const PAGES = ["總覽", "AI 指令", "交易", "待確認", "報表", "對帳", "關帳", "提醒事項", "會計科目", "規則", "帳戶", "設定", "紀錄"];
/** Whom the owner has to look for by this name, in any language */
const OFFICE = "Secretary of State";
/** What a text names in 「」: a page, a button, a field; or, with a file of docs/, a section of the English guides */
const spokenOf = (key) => all(key, /「([^」{]+)」/g);

const forms = {};
/** How many plurals a language has. Spanish, French and Portuguese have one more for whole millions, which nothing here counts */
const pluralsOf = (lang) => (forms[lang] ??= new Set(Array.from({ length: 1000 }, (_, n) => new Intl.PluralRules(lang).select(n / 2))).size);

/** What is wrong with a text, by what is looked at; each false when it is right */
const LOOKS_AT = {
  "the values, elements and figures of each text"(key, text, lang) {
    const values = (s) => inOrder([...new Set(all(s, /\{(\w+)/g))]);
    const elements = (s) => inOrder(all(s, /<\/?\w+>/g));
    return [
      values(text) !== values(key) && `has the values ${values(text) || "(none)"}, not ${values(key) || "(none)"}`,
      elements(text) !== elements(key) && `has the elements ${elements(text) || "(none)"}, not ${elements(key) || "(none)"}`,
      text.split("\n").length !== key.split("\n").length && "does not have the same lines",
      ...all(text, /\{\w+\|([^}]*)\}/g).map((f) => f.split("|").length !== pluralsOf(lang) && `"${f}" is not ${pluralsOf(lang)} forms`),
      // Not a month, which has a name in many languages
      ...figures(bare(key).replace(/\d+ 月/g, "")).map((figure) => !figures(text).includes(figure) && `does not have the figure ${figure}`),
      ...figures(text).map((figure) => !figures(key).includes(figure) && !IN_WORDS[figure]?.test(key) && `has the figure ${figure}, which the text does not`),
    ];
  },

  "what each text calls a page, a button and a name"(key, text, lang) {
    const says = (name) => text.toLowerCase().includes(name.toLowerCase());
    const spoken = [...spokenOf(key), ...PAGES.filter((p) => key.includes(`${p}頁`))];
    return [
      ...latin(key).map((name) => [LANGUAGES[lang].names?.[name] ?? name].flat()).map((name) => !name.some(says) && `does not have the name ${name.join(" or ")}`),
      ...spoken.map((name) => {
        const there = [...new Set(KEYS.filter((k) => title(k) === name).map((k) => title(CATALOGUES[lang][k])))];
        return there.length > 0 && !there.some(says) && `does not call 「${name}」 what the page does: ${there.join(" or ")}`;
      }),
    ];
  },

  "that each text is in the language"(key, text, lang) {
    const { han, names = {}, latin: own, same = [] } = LANGUAGES[lang];
    const known = new Set([...latin(key), ...latin(key).flatMap((name) => names[name] ?? []), ...(own ?? [])].map((x) => x.toLowerCase()));
    return [
      !text && bare(key) && "is empty", // Nothing stands between two sentences in Chinese and Japanese (##句間)
      ...new Set(all(text, /\p{Script=Han}/gu).map((c) => !han?.has(c) && `has the character ${c}, which the language does not`)),
      own ? latin(text).map((w) => !known.has(w.toLowerCase()) && `has the word ${w}: translate it, or put it in "latin"`)
        : [lang !== "en" && text === ENGLISH[key] && latin(text).some((w) => !known.has(w.toLowerCase())) && !same.includes(text) && 'is the English text: translate it, or put it in "same"',
           lang !== "en" && word("the", "and", "of", "is", "are", "with", "your", "you", "this", "that", "these", "from", "it", "its", "to", "by").test(plain(text).replace(OFFICE, "")) && "has English words in it"],
    ].flat();
  },

  "how each text is written"(key, text, lang) {
    const { marks, wide, spaced = !wide, wrong = [] } = LANGUAGES[lang];
    // The short name of a month can have a full stop of its own (janv.)
    const end = / 月$/.test(key) ? /./ : { "。": /[.。}]$/, "？": /[?？]$/, "：": /[:：]$/, "…": /…$/ }[bare(key).slice(-1)];
    const edges = (s) => [/^ /.test(s), / $/.test(s)];
    const [edge, there] = [edges(text), edges(ENGLISH[key])];
    const [open, close] = marks;
    return [
      end ? !end.test(text.trimEnd()) && "does not end as the text does" : /[.。?？:：…]$/.test(text.trimEnd()) && "ends with a mark, which the text does not",
      (spaced ? edge.join() !== there.join() : edge.some((e, i) => e && !there[i])) && "has a space at an end, or none, where the English is the other way",
      ...all(text, /["'“”‘’„‚«»‹›「」『』]/g).map((m) => !marks.includes(m) && `has the mark ${m}: here it is ${marks}`),
      count(text, open) !== count(text, close) && `does not have as many ${open} as ${close}`,
      /\.\.\.|  /.test(text) && "has three dots for …, or two spaces",
      ...all(text, wide ? /[,;:?!()]/g : /[，。、；：？！（）・｜]/g).map((m) => !(wide && key.includes(m)) && `has the mark ${m}, which is ${wide ? "full" : "half"} width here`),
      ...wrong.map(([pattern, right]) => {
        const [not] = pattern.exec(text) ?? [];
        // A word in Latin letters that the Chinese text has too is a name
        return not !== undefined && !(/^[\w -]+$/.test(not) && key.includes(not)) && `has "${not}": ${right}`;
      }),
    ];
  },
};

test("the texts in the code: each name in 「」 is what a page, a button or a field is called", () => {
  const called = new Set(KEYS.map(title));
  const found = KEYS.flatMap((key) => (key.includes("docs/") ? [] : spokenOf(key).filter((name) => !called.has(name)).map((name) => `${key}\n    nothing is called 「${name}」`)));
  assert.ok(!found.length, `\n${found.join("\n")}`);
});

for (const [lang, texts] of Object.entries(CATALOGUES)) {
  for (const [what, problems] of Object.entries(LOOKS_AT)) {
    test(`${lang}: ${what}`, () => {
      const found = KEYS.flatMap((key) => problems(key, texts[key] ?? "", lang).filter(Boolean).map((p) => `${key}\n    ${texts[key]}\n    ${p}`));
      assert.ok(!found.length, `\n${found.join("\n")}`);
    });
  }
}
