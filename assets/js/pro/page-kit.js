// assets/js/pro/page-kit.js — what the client-report screens share: announcements, focus, dates, downloads.
import { esc } from "./export.js";

export { esc };
export const $ = (s, r = document) => r.querySelector(s);
export const say = (t) => { const live = $("#pro-live"); live.textContent = ""; setTimeout(() => (live.textContent = t), 30); };
export const when = (iso) => (iso ? `<time datetime="${esc(iso)}">${esc(String(iso).slice(0, 16).replace("T", " "))} UTC</time>` : "never");
export const shortDigest = (d) => `<code title="${esc(d)}">${esc(String(d).slice(7, 19))}</code>`;
export const warn = (t) => `<p class="pr-warn" role="alert">${esc(t)}</p>`;

/** Replaces a region and keeps keyboard focus: on the named element, else on the same control if it is still there. */
export function draw(region, html, focus) {
  const kept = region.contains(document.activeElement) ? document.activeElement.id : null;
  region.innerHTML = html;
  region.hidden = !html;
  const target = (focus && $(focus)) || (kept && document.getElementById(kept));
  if (target) { if (!target.matches("a,button,input,select,textarea")) target.tabIndex = -1; target.focus(); }
}
export function download(name, text, mime = "application/json") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
export async function copyText(text, done) {
  try { await navigator.clipboard.writeText(text); say(done); } catch { say("Copying is blocked. Select the text and copy it."); }
}
export const dateInput = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
/** The end of the chosen day in UTC, as the labels say. */
export const endOfDay = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T23:59:59Z` : "");
export async function memberId() {
  try { const r = await fetch("/api/auth/me", { credentials: "include" }); return r.ok ? (await r.json()).user?.id ?? null : null; } catch { return undefined; }
}
export const deviceStorage = () => { try { localStorage.getItem("x"); return localStorage; } catch { return null; } };
/** A stored code such as no_price as words. */
export const words = (code) => String(code ?? "").replaceAll("_", " ");
