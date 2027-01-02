/* DeFiScoring – Admin: review of challenged research-assistant answers (#806).
 * Pure renderers over /api/admin/answer-reviews. The queue holds no figure and
 * no member; an answer is drawn only for the reviewer who took it. */
import { escapeHtml as e, renderReadGate, when } from "./admin-universe-view.js";

export const OUTCOMES = Object.freeze({
  stands: "The answer stands",
  reworded: "One statement needs other words",
  not_supported: "The evidence does not support the answer (its figures are withheld)",
  insufficient_evidence: "The evidence is not enough to decide",
});
const REASONS = {
  figure_not_in_answer: "It uses a number or amount that is not in the answer or its evidence. Write figures in digits, as the answer does.",
  contact_or_link: "It has a link, an address or a credential.",
  trade_instruction: "It reads as advice to trade.", eligibility_determination: "It says whether someone is eligible.",
  required: "Fill this in.", unchanged: "The new words are the same as the old ones.", too_long: "It is too long.",
};
const FIELD = { explanation: "Explanation", corrected_text: "New wording", statement_id: "Statement", outcome: "Decision" };
const at = (ms) => when(new Date(ms).toISOString());

export function renderQueue(body, status = 200) {
  if (status >= 400 || !Array.isArray(body?.items)) return renderReadGate(status >= 400 ? status : 503, { what: "The review queue" });
  if (!body.items.length) return `<h2>Waiting</h2><p data-state="empty">Nothing is waiting for a review.</p>`;
  return `<h2>Waiting</h2><p>${body.items.length < body.total ? `The oldest ${e(body.items.length)} of ${e(body.total)}.` : `${e(body.total)} in all, oldest first.`} An answer opens only for the person who takes it.</p>
    <ul data-queue>${body.items.map((i) => `<li data-item="${e(i.id)}"><p><strong>${e(i.id)}</strong><br>Sent ${e(at(i.sent_at))}. ${i.own ? "This is your own request, so someone else must review it." : i.held_by_you ? "You took it." : i.state === "received" ? "Nobody has taken it." : i.can_take ? "Taken more than 72 hours ago with no decision." : "Another reviewer has it."}</p>
      ${i.held_by_you ? `<button type="button" data-act="open" data-id="${e(i.id)}">Open<span class="sr-only"> ${e(i.id)}</span></button>` : i.can_take ? `<button type="button" data-act="take" data-id="${e(i.id)}" data-version="${e(i.version)}">Take<span class="sr-only"> ${e(i.id)}</span></button>` : ""}</li>`).join("")}</ul>`;
}

export function renderItem({ item, content }) {
  if (!content) return `<h2>${e(item.id)}</h2><p data-state="closed">${["decided", "withdrawn"].includes(item.state) ? "This review is closed. Its content is no longer shown to reviewers." : "You do not hold this review, so its content is not shown."}</p><button type="button" data-act="queue">Back to the queue</button>`;
  const options = content.statements.map((s, i) => `<option value="${e(s.id)}"${s.id === content.statement_id ? " selected" : ""}>Statement ${i + 1}</option>`).join("");
  const n = content.statements.findIndex((s) => s.id === content.statement_id);
  return `<button type="button" data-act="queue">Back to the queue</button>
    <h2 id="ar-item" tabindex="-1">${e(content.question)}</h2>
    <p>Holdings as of ${e(when(content.as_of))}. Run ${e(content.run_id)}. ${content.model_revision ? `Model ${e(content.model_revision)}.` : `Fixed wording ${e(content.wording_version)}, no AI model.`}${content.partial ? " Partial: some of the portfolio could not be worked out." : ""}${content.changed_since ? " The holdings have changed since." : ""}</p>
    <p data-doubt><strong>Looks wrong to the member:</strong> ${n < 0 ? "not stated which statement" : `statement ${n + 1}`}. <strong>Note:</strong> ${content.note ? e(content.note) : "none"}</p>
    <ol data-statements>${content.statements.map((s) => `<li data-statement="${e(s.id)}"><p>${e(s.text)}</p><details open><summary>${e(s.kind)}: evidence</summary><dl>${s.evidence.map(([k, v]) => `<dt>${e(k)}</dt><dd>${e(v)}</dd>`).join("")}</dl></details></li>`).join("")}</ol>
    <h3>What could make this wrong</h3><ul>${content.limits.map((t) => `<li>${e(t)}</li>`).join("")}</ul>
    <form id="ar-form" data-id="${e(item.id)}" data-version="${e(item.version)}"><h3>Your decision</h3>
      <p>The member reads what you write. Use only numbers that are in the answer or its evidence, and give no advice to trade. A decision cannot be changed.</p>
      <label for="ar-outcome">Decision</label><select id="ar-outcome"><option value="">Choose one</option>${Object.entries(OUTCOMES).map(([k, t]) => `<option value="${k}">${e(t)}</option>`).join("")}</select>
      <label for="ar-statement">Statement</label><select id="ar-statement"><option value="">The whole answer</option>${options}</select>
      <label for="ar-explanation">Explanation</label><textarea id="ar-explanation" rows="4" maxlength="1000"></textarea>
      <div id="ar-words" hidden><label for="ar-corrected">New wording of that statement</label><textarea id="ar-corrected" rows="3" maxlength="500"></textarea></div>
      <p><button type="submit">Record the decision</button></p></form>`;
}

/** One sentence for a refused change, and the field it is about. */
export function refusalText(status, body) {
  if (status === 401) return { text: "Your session has ended. Nothing was recorded." };
  if (status === 409) return { text: "This review changed meanwhile. Nothing was recorded. Go back to the queue to see where it stands." };
  if (status === 400 && FIELD[body?.field]) return { text: `${FIELD[body.field]}: ${REASONS[body.reason] || "This cannot be used."} Nothing was recorded.`, field: body.field };
  if (status === 403) return { text: "You may not do this. Nothing was recorded." };
  return { text: "It could not be confirmed that this was recorded. Go back to the queue to see where it stands." };
}
