// htmx 請求失敗時，把伺服器回的訊息顯示出來。
document.addEventListener("htmx:responseError", function (e) {
  // 彈出視窗裡的表單：錯誤寫在視窗裡（視窗在最上層，蓋住底下的 toast）
  var dlg = e.detail.elt && e.detail.elt.closest && e.detail.elt.closest("dialog.modal");
  if (dlg) {
    var box = dlg.querySelector(".modal-error");
    box.textContent = e.detail.xhr.responseText || "操作失敗（" + e.detail.xhr.status + "）";
    box.hidden = false;
    return;
  }
  var t = document.getElementById("toast");
  if (!t) return;
  t.textContent = e.detail.xhr.responseText || "操作失敗（" + e.detail.xhr.status + "）";
  t.style.display = "block";
  clearTimeout(t._h);
  t._h = setTimeout(function () { t.style.display = "none"; }, 6000);
});

// ---- 彈出視窗：[data-open="id"] 打開，[data-close] 或點視窗外關閉 ----
function openDialog(dlg) {
  if (!dlg || dlg.open) return;
  var box = dlg.querySelector(".modal-error");
  if (box) { box.hidden = true; box.textContent = ""; }
  dlg.showModal();
  var first = dlg.querySelector(".modal-body input:not([type=hidden]):not([type=checkbox]), .modal-body select, .modal-body textarea");
  if (first) first.focus();
}
document.addEventListener("click", function (e) {
  var opener = e.target.closest("[data-open]");
  if (opener) {
    var target = document.getElementById(opener.getAttribute("data-open"));
    if (target) { e.preventDefault(); openDialog(target); } // 連結形式的開啟鈕：有視窗就不跳頁
    return;
  }
  var closer = e.target.closest("[data-close]");
  if (closer) { var d = closer.closest("dialog"); if (d) d.close(); return; }
  // 點在視窗外（backdrop）：事件的目標是 dialog 本身
  if (e.target.tagName === "DIALOG" && e.target.classList.contains("modal")) {
    var r = e.target.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) e.target.close();
  }
});
document.addEventListener("DOMContentLoaded", function () {
  document.querySelectorAll("dialog.modal[data-autoopen]").forEach(openDialog);
});

// ---- 選單、月份或勾選框改了就送出（[data-autosubmit]）；選到「自訂」（value=custom）時先讓你填日期 ----
document.addEventListener("change", function (e) {
  var sel = e.target.closest && e.target.closest("select[data-autosubmit], input[data-autosubmit]");
  if (!sel || !sel.form) return;
  // A month typed digit by digit is 0002, 0020, 0202 before 2025, and Chromium fires change on each: wait for a real year
  if (sel.type === "month" && sel.value && !/^[1-9]\d{3}-/.test(sel.value)) return;
  var month = sel.form.querySelector('select[name="month"]');
  if (month && month.value === "custom") {
    var from = sel.form.querySelector('input[name="from"]');
    if (sel === month && from) from.focus();
    return;
  }
  sel.form.requestSubmit ? sel.form.requestSubmit() : sel.form.submit();
});

// ---- AI 指令：Enter 送出（輸入法選字中不算）、顯示選了哪些檔案、送出時先顯示你的訊息、捲到最新 ----
// Not on a new conversation's start page, which has nothing to scroll to yet
function chatBottom() { var c = document.getElementById("chat"); if (c && c.children.length) window.scrollTo(0, document.body.scrollHeight); }
document.addEventListener("DOMContentLoaded", chatBottom);
document.addEventListener("keydown", function (e) {
  var ta = e.target.closest && e.target.closest("form.composer textarea");
  if (!ta || e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  ta.form.requestSubmit();
});
document.addEventListener("change", function (e) {
  var input = e.target.closest && e.target.closest("form.composer input[type=file]");
  if (!input) return;
  var names = Array.prototype.map.call(input.files, function (f) { return f.name; });
  input.form.querySelector(".composer-files").textContent = names.join("、");
});
document.addEventListener("htmx:beforeRequest", function (e) {
  var form = e.detail.elt;
  if (!form.matches || !form.matches("form.composer")) return;
  var chat = document.getElementById("chat");
  var text = form.querySelector("textarea").value.trim();
  var files = form.querySelector(".composer-files").textContent;
  var pending = document.createElement("div");
  pending.className = "chat-pending";
  var mine = document.createElement("div");
  mine.className = "msg msg-user";
  mine.textContent = text + (files ? (text ? "\n" : "") + "📎 " + files : "");
  var wait = document.createElement("div");
  wait.className = "msg msg-ai muted";
  wait.textContent = "AI 正在查資料…";
  pending.appendChild(mine);
  pending.appendChild(wait);
  chat.appendChild(pending);
  chatBottom();
});
document.addEventListener("htmx:afterRequest", function (e) {
  var form = e.detail.elt;
  if (!form.matches || !form.matches("form.composer")) return;
  document.querySelectorAll(".chat-pending").forEach(function (n) { n.remove(); });
  if (e.detail.successful) { form.reset(); form.querySelector(".composer-files").textContent = ""; }
  chatBottom();
});
// AI 回覆從「回答中」換成結果時捲到最新
document.addEventListener("htmx:afterSwap", function (e) {
  if (e.detail.target && e.detail.target.classList && e.detail.target.classList.contains("thinking")) chatBottom();
});
// A 常用指令 puts its prompt in the message box, cursor at the end, and sends nothing: the owner can attach invoices or
// add details first
document.addEventListener("click", function (e) {
  var b = e.target.closest && e.target.closest("[data-prompt]");
  var ta = b && document.querySelector("form.composer textarea");
  if (!ta) return;
  ta.value = b.getAttribute("data-prompt");
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
});

// A 待確認 card's 「這個對象以後都這樣分」 is pre-checked for the 分類 the owner's history backs ([data-precheck]). Picking
// another 分類 on the card unchecks it, so confirming does not quietly make a 規則 for a 分類 that history never backed;
// the owner can check it again by hand. It never checks a box itself.
document.addEventListener("change", function (e) {
  var sel = e.target.closest && e.target.closest('select[name="category_code"]');
  if (!sel || !sel.form) return;
  var box = sel.form.querySelector('input[name="make_rule"][data-precheck]');
  if (box && sel.value !== box.getAttribute("data-precheck")) box.checked = false;
});
