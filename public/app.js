// ---- A form after it is sent (its server half and what it promises: src/views/send.tsx) ----
// Every form htmx sends is one. Its reason stands where the form has a place for it (.reason), or at its end.
function sayWhy(form, text) {
  var box = form.querySelector(".reason");
  if (!box) {
    if (!text) return;
    box = document.createElement("div");
    box.className = "reason";
    box.setAttribute("role", "alert");
    form.appendChild(box);
  }
  box.textContent = text;
  box.hidden = !text;
  if (text) box.scrollIntoView({ block: "nearest" });
}
function sentForm(e) { return e.detail.elt && e.detail.elt.tagName === "FORM" ? e.detail.elt : null; }
function refused(e, text) {
  var form = sentForm(e);
  if (!form) return; // A progress that reads itself again: the next read says how it stands
  if (form.getAttribute("hx-trigger") === "change") form.reset(); // Back to the value that is saved
  sayWhy(form, text);
}
document.addEventListener("htmx:beforeRequest", function (e) { var form = sentForm(e); if (form) sayWhy(form, ""); });
document.addEventListener("htmx:responseError", function (e) {
  var x = e.detail.xhr;
  // The server's own reasons are plain text; anything else is a page of Cloudflare's
  var own = /^text\/plain/.test(x.getResponseHeader("Content-Type") || "") && x.responseText;
  refused(e, own || document.body.getAttribute("data-no-reason"));
});
["htmx:sendError", "htmx:timeout"].forEach(function (name) {
  document.addEventListener(name, function (e) { refused(e, document.body.getAttribute("data-no-answer")); });
});
document.addEventListener("click", function (e) {
  var b = e.target.closest("button[data-confirm]");
  if (b && !window.confirm(b.getAttribute("data-confirm"))) e.preventDefault();
});
// A page the browser kept as it was left (the back button) has its buttons locked and its figures old: load it again
window.addEventListener("pageshow", function (e) { if (e.persisted) location.reload(); });

// ---- Dialogs: [data-open="id"] opens one, [data-close] or a click outside it closes it ----
function openDialog(dlg) {
  if (!dlg || dlg.open) return;
  sayWhy(dlg, "");
  dlg.showModal();
  var first = dlg.querySelector(".modal-body input:not([type=hidden]):not([type=checkbox]), .modal-body select, .modal-body textarea");
  if (first) first.focus();
}
document.addEventListener("click", function (e) {
  var opener = e.target.closest("[data-open]");
  if (opener) {
    var target = document.getElementById(opener.getAttribute("data-open"));
    if (target) { e.preventDefault(); openDialog(target); } // A link that opens one: no page load when it is here
    return;
  }
  var closer = e.target.closest("[data-close]");
  if (closer) { var d = closer.closest("dialog"); if (d) d.close(); return; }
  // A click outside it (the backdrop) has the dialog itself as its target
  if (e.target.tagName === "DIALOG" && e.target.classList.contains("modal")) {
    var r = e.target.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) e.target.close();
  }
});
document.addEventListener("DOMContentLoaded", function () {
  document.querySelectorAll("dialog.modal[data-autoopen]").forEach(openDialog);
});

// ---- A filter that applies as it changes ([data-autosubmit]); 自訂 (value=custom) waits for its dates ----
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

// ---- AI 指令: Enter sends (not while an input method is choosing), the chosen files are named, a message shows while it is on
// its way, and the newest is in view ----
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
  var shown = input.form.querySelector(".composer-files");
  shown.textContent = names.join(shown.getAttribute("data-between"));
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
  wait.textContent = form.getAttribute("data-wait");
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
// The AI's reply took the place of its progress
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
