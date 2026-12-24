// What becomes of a form once it is sent. Every write from a page is a `Send`, and whatever the form, the owner sees one of
// four things:
// - sending: its buttons are locked, and sending it again does nothing;
// - done: the page shows the new state, because the route redirected (that page loads) or answered the part of the page
//   that changed (`replace`, `into`, `append`), with any other part the write changed (`also`, `Gone`);
// - refused: the reason stands in the form, at its end or where it has a `Reason`, and what was filled in stays. A form
//   sent `on` change goes back to the saved value;
// - no answer (the connection is gone, the sign-in has expired): the same place says so, and it can be sent again.
// A route needs to know none of this. It answers a redirect or the part that changed, or throws a LedgerError.
// htmx sends the form, public/app.js shows a refusal; without scripts the browser sends the form as any other.
import type { MiddlewareHandler } from "hono";
import type { Child, FC } from "hono/jsx";
import { say } from "../i18n";
import { SHOWN } from "../lib/audit";

interface SendProps {
  /** The address it is sent to */
  to: string;
  /** The element (a CSS selector) the answer takes the place of; an empty answer removes it */
  replace?: string;
  /** The element the answer is put in */
  into?: string;
  /** The element the answer is added to the end of */
  append?: string;
  /** Sent as soon as a control in it changes, with no button. What answers it has to show the value saved: the part it is in, or the page */
  on?: "change";
  /** It sends files */
  files?: boolean;
  /** What the page shows of the thing the form decides on, sent along so that a page left open decides on nothing else (`changedSince`, src/lib/audit.ts) */
  shown?: Record<string, unknown>;
  /** It comes with the answer to another form (`along`) */
  also?: boolean;
  id?: string;
  class?: string;
  style?: string;
  children?: Child;
  [data: `data-${string}`]: string | undefined;
}

/** For an element that comes with the answer to a form it is not in, because the write changed it too: it takes the place of the one with its id. */
export const along = (also?: boolean) => (also ? { "hx-swap-oob": "true" } : {});
/** The same for one that is no longer there: it takes the element with this id away. */
export const Gone: FC<{ id: string }> = ({ id }) => <div id={id} hx-swap-oob="delete"></div>;

export const Send: FC<SendProps> = ({ to, replace, into, append, on, files, shown, also, children, ...rest }) => {
  const encoding = files ? "multipart/form-data" : undefined;
  return (
    <form
      {...rest} {...along(also)} method="post" action={to} enctype={encoding} autocomplete={on ? "off" : undefined}
      hx-post={to} hx-encoding={encoding} hx-trigger={on} hx-sync="this:drop"
      hx-target={replace ?? into ?? append} hx-swap={replace ? "outerHTML" : into ? "innerHTML" : append ? "beforeend" : "none"} hx-indicator={replace}
      hx-disabled-elt={on ? undefined : `form[action='${to}'] button[type=submit]`}
    >
      {shown && <input type="hidden" name={SHOWN} value={JSON.stringify(shown)} />}
      {children}
    </form>
  );
};

/**
 * A button of a `Send` that does more than send it. `to`: it sends the form there instead, whatever is filled in (不要,
 * 作廢, 刪除); it comes after the form's own button, which is the one Enter presses. `confirm`: the question asked first.
 */
export const SendButton: FC<{ to?: string; confirm?: string; class?: string; children?: Child }> = ({ to, confirm, class: cls, children }) => (
  <button type="submit" class={cls} formaction={to} formnovalidate={!!to} data-confirm={confirm}>{children}</button>
);

/** Where a `Send` says why it was refused, when that is not at its end */
export const Reason: FC = () => <div class="reason" role="alert" hidden></div>;

/** What the script says when the answer has no reason in it, on the page's body */
export const sendTexts = () => ({
  "data-no-answer": say("沒有收到回應，不確定有沒有存到。重新整理看看現在的樣子，沒有的話再送一次。"),
  "data-no-reason": say("伺服器發生錯誤"),
});

/**
 * A redirect, as a sent form needs it: htmx would put the new page inside the open one, so the browser is told to load it
 * (HX-Redirect).
 */
export const sendRedirects: MiddlewareHandler = async (c, next) => {
  await next();
  const to = c.res.headers.get("Location");
  if (!c.req.header("HX-Request") || !to || c.res.status < 300 || c.res.status > 399) return;
  c.res = new Response(null, { status: 200, headers: { "HX-Redirect": loadable(to, c.req.header("HX-Current-URL") ?? "", c.req.url) } });
};

/**
 * Address `to` so that the browser loads it from the page open at `from`. To a # on that same page it would only scroll,
 * and what was saved would not show: a ? or & with nothing after it makes it another address to the browser, and the
 * same one to us.
 */
function loadable(to: string, from: string, base: string): string {
  const next = new URL(to, base);
  const page = (href: string) => href.split("#")[0];
  if (!next.hash || page(next.href) !== page(from)) return to;
  return next.pathname + (next.search ? `${next.search}&` : "?") + next.hash;
}
