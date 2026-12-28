/* DeFi Scoring – risk-chatbot.js
 *
 * The conversation behind both AI advisors: start step, messages, report and
 * PDF download. The markup is _includes/dashboard/advisor-chat.html (every id
 * below comes from there). /dashboard/risk-chatbot/ uses this file as it is;
 * /dashboard/rwa-chatbot/ passes its own first question, context, report facts
 * and PDF to DefiAdvisorChat.mount() (assets/js/rwa-chatbot.js).
 *
 *   POST /api/chatbot/message  { sessionId, message }
 *   POST /api/chatbot/consent  { email, marketing: true }
 *
 * The second call is made only for a visitor who ticked the box for product
 * updates, and it is the only one that carries the address: a message names
 * nobody, so what somebody tells the advisor is not filed under their email.
 */
(function () {
  if (window.DefiAdvisorChat) return;

  // Both limits are the Worker's (worker/handlers/chatbot.js): the longest
  // message it takes, and how long it keeps a conversation after the last one.
  const MAX_LENGTH = 1500;
  const KEPT_FOR_MS = 60 * 60 * 1000;
  // A model answer takes seconds. After this long the visitor gets to decide.
  const PATIENCE_MS = 60 * 1000;
  // The word that makes the model write the report instead of the next question.
  const FINISH = "finish";
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  const GREETING = "Hi. I will ask 5 to 7 short questions, one at a time. You can press Finish & report as soon as you have answered enough.";
  const QUESTION = "First question: what is your main goal for investing in DeFi?";

  let options = {};
  let chat = null;

  function $(id) { return document.getElementById(id); }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function workerUrl(path) {
    return (window.DEFI_RISK_WORKER_URL || "").replace(/\/+$/, "") + path;
  }

  function newSessionId() {
    const buf = new Uint8Array(8);
    window.crypto.getRandomValues(buf);
    return (options.sessionPrefix || "") + Array.from(buf).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  // { ok, status, data }. Status 0 means that no answer arrived. The raw reason
  // goes to the console; the page only ever shows its own sentences.
  async function post(path, body) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), PATIENCE_MS);
    let res = null, data = null, reason = "";
    try {
      res = await fetch(workerUrl(path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: stop.signal,
      });
      data = await res.json();
    } catch (e) {
      reason = e && e.message;
    }
    clearTimeout(timer);
    const ok = !!(res && res.ok && data && data.success === true);
    if (!ok) console.warn("[advisor]", path, res ? res.status : "no answer", (data && data.error) || reason);
    return { ok, status: res ? res.status : 0, data };
  }

  // ---------- Start step ---------------------------------------------------
  let saving = false;
  let unconfirmed = "";                     // an address whose save was not confirmed
  let emailOffered = false;

  function toggleEmail() {
    const wanted = $("chat-consent-checkbox").checked;
    $("chat-email-field").hidden = !wanted;
    clearStartErrors();
    offerEmail();
  }

  // The account's own address, once, and only after the box was ticked.
  function offerEmail() {
    const field = $("chat-email");
    const auth = window.DefiAuth && window.DefiAuth.snapshot();
    const known = auth && auth.isSignedIn && auth.user && auth.user.email;
    if (emailOffered || !known || !$("chat-consent-checkbox").checked) return;
    emailOffered = true;
    if (!field.value) field.value = known;
  }

  function clearStartErrors() {
    $("chat-email").removeAttribute("aria-invalid");
    $("chat-email-error").textContent = "";
    $("chat-start-error").textContent = "";
    $("chat-start-without").hidden = true;
    $("chat-start").textContent = "Start the chat";
  }

  function emailError(text) {
    $("chat-email").setAttribute("aria-invalid", "true");
    $("chat-email-error").textContent = text;
    $("chat-email").focus();
  }

  async function onStart(ev) {
    ev.preventDefault();
    if (saving) return;
    clearStartErrors();
    if (!$("chat-consent-checkbox").checked) return begin();
    const address = $("chat-email").value.trim();
    if (!EMAIL.test(address)) return emailError("Enter an email address such as name@example.com, or untick the box above. The chat does not need one.");

    saving = true;
    $("chat-start").setAttribute("aria-disabled", "true");
    ["chat-email", "chat-consent-checkbox"].forEach((id) => { $(id).disabled = true; });
    $("chat-start-status").textContent = "Saving your email address…";
    const res = await post("/api/chatbot/consent", { email: address, marketing: true });
    saving = false;
    unconfirmed = res.status === 0 ? address : "";
    ["chat-email", "chat-consent-checkbox"].forEach((id) => { $(id).disabled = false; });
    $("chat-start").removeAttribute("aria-disabled");
    $("chat-start-status").textContent = "";

    // Not "you will get updates": an address that opted out before stays opted
    // out, and the Worker gives the same answer for every address.
    if (res.ok) return begin("Your email address was saved.");
    if (res.status === 400) return emailError("This email address was not accepted. Check it, or untick the box above.");
    $("chat-start-error").textContent = (res.status === 0
      ? "No answer arrived, so we do not know whether your email address was saved."
      : "Your email address could not be saved.") +
      " Try again, or start the chat without updates.";
    $("chat-start").textContent = "Try again";
    $("chat-start-without").hidden = false;
  }

  // The address may be stored although nobody told us: take the yes back.
  async function withdraw() {
    const res = await post("/api/chatbot/consent", { email: unconfirmed, marketing: false });
    if (res.ok) unconfirmed = "";
    else setStatus("Your email address may be on the list for product updates. The privacy policy says how to have it removed.");
  }

  function begin(note) {
    clearStartErrors();
    if (unconfirmed && !note) withdraw();
    chat = { id: newSessionId(), busy: false, answers: 0, lastAnswerAt: 0, contextSent: false, report: null };
    $("chat-consent").hidden = true;
    $("chat-panel").hidden = false;
    addMessage("assistant", GREETING);
    const question = addMessage("assistant", options.question || QUESTION).querySelector(".chat-bubble");
    setStatus(note || "");
    // The conversation appears together with its first question, and a screen
    // reader announces only what is added later. The field carries the question.
    question.id = "chat-first-question";
    $("chat-input").setAttribute("aria-describedby", question.id + " chat-error");
    $("chat-input").focus();
  }

  // ---------- Conversation -------------------------------------------------
  function addMessage(role, text) {
    const log = $("chat-messages");
    const row = el("div", "chat-row chat-row--" + role);
    const bubble = el("div", "chat-bubble chat-bubble--" + role);
    bubble.appendChild(el("span", "defi-sr-only", role === "user" ? "You: " : "Advisor: "));
    bubble.appendChild(document.createTextNode(text));
    row.appendChild(bubble);
    log.appendChild(row);
    // To the first line of the newest message: a long one is read from the top.
    log.scrollTop = row.offsetTop - 14;
    return row;
  }

  function setStatus(text) { $("chat-status").textContent = text; }

  // Focus alone may leave a heading under the bar that sticks to the top.
  function goTo(heading) {
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: "start" });
  }

  function setBusy(on, text) {
    chat.busy = on;
    // Not `disabled`: that would drop the focus of whoever pressed the button.
    ["chat-send", "chat-finish", "chat-retry"].forEach((id) => {
      if (on) $(id).setAttribute("aria-disabled", "true"); else $(id).removeAttribute("aria-disabled");
    });
    setStatus(text || "");
  }

  function clearProblem() {
    $("chat-error").textContent = "";
    $("chat-retry").hidden = true;
    $("chat-input").removeAttribute("aria-invalid");
  }

  // `action` { label, run } is offered next to the sentence.
  function showProblem(text, action) {
    $("chat-error").textContent = text;
    $("chat-retry").hidden = !action;
    if (action) {
      $("chat-retry").textContent = action.label;
      $("chat-retry").onclick = () => { if (!chat.busy) action.run(); };
    }
  }

  function fieldError(text) {
    clearProblem();
    showProblem(text);
    $("chat-input").setAttribute("aria-invalid", "true");
    $("chat-input").focus();
  }

  const TOO_LONG = "Your answer is too long. Shorten it a little, then send it again.";

  // What went wrong, in words, and whether sending the same again can help.
  function explain(status, hasText) {
    if (status === 413 && hasText) return { text: TOO_LONG, again: false };
    if ((status === 401 || status === 402 || status === 403) && hasText) {
      return { text: "The advisor did not accept this answer. Change it, then send it again.", again: false };
    }
    const what = status === 0 ? "No answer arrived. Check your connection, then try again."
      : status === 429 ? "Too many messages were sent from your connection. Wait a minute, then try again."
      : "The advisor did not answer. Try again in a moment.";
    return { text: what + (hasText ? " Your text is still in the field." : ""), again: true };
  }

  // Facts for the model go in front of the first answer they fit with, once.
  function withContext(words) {
    const context = !chat.contextSent && options.context ? options.context() : "";
    const full = context ? context + "\n\nUSER: " + words : words;
    return context && full.length <= MAX_LENGTH ? { message: full, context: true } : { message: words, context: false };
  }

  function onSend(ev) {
    if (ev) ev.preventDefault();
    if (!chat || chat.busy || chat.report) return;
    const text = $("chat-input").value.trim();
    if (!text) return fieldError("Type your answer first.");
    ask(text, false);
  }

  function onFinish() {
    if (!chat || chat.busy || chat.report) return;
    const text = $("chat-input").value.trim();
    if (!text && !chat.answers) return fieldError("Answer the first question before you finish. The report is written from your answers.");
    ask(text, true);
  }

  // Sends an answer, a request for the report, or both when somebody presses
  // Finish with an answer still in the field.
  async function ask(text, finish) {
    const words = !finish ? text : text ? text + "\n\n" + FINISH : FINISH;
    if (words.length > MAX_LENGTH) return fieldError(TOO_LONG);
    if (chat.lastAnswerAt && Date.now() - chat.lastAnswerAt > KEPT_FOR_MS) {
      clearProblem();
      return showProblem("This conversation was deleted because an hour passed without a message. Start a new chat to go on.", { label: "Start a new chat", run: restart });
    }

    const current = chat;
    const payload = withContext(words);
    if (document.activeElement === $("chat-retry")) (finish ? $("chat-finish") : $("chat-input")).focus();
    clearProblem();
    const row = text ? addMessage("user", text) : null;
    $("chat-input").value = "";
    if (!finish) $("chat-input").focus();
    setBusy(true, finish ? "Writing your report…" : "The advisor is writing…");
    const lost = current.unanswered;
    // The Worker keeps an answer that did not arrive for ten minutes. After that the
    // conversation may be gone, and a report would be written from nothing.
    if (lost && finish && Date.now() - lost.at > 9 * 60 * 1000) {
      setBusy(false);
      if (row) row.remove();
      $("chat-input").value = text;
      return showProblem("The report did not arrive, and it is no longer kept. Start a new chat to get one.", { label: "Start a new chat", run: restart });
    }
    const messageId = lost && lost.message === payload.message ? lost.id : newSessionId();
    const res = await post("/api/chatbot/message", { sessionId: current.id, message: payload.message, messageId });
    current.unanswered = res.status === 0 ? { id: messageId, message: payload.message, at: lost && lost.message === payload.message ? lost.at : Date.now() } : null;
    setBusy(false);

    const reply = res.ok ? String(res.data.reply || "").trim() : "";
    if (!res.ok || !reply) {
      // The Worker keeps nothing of a message it could not answer, so the
      // conversation shows none either and the text goes back to its writer.
      if (row) row.remove();
      $("chat-input").value = [text, $("chat-input").value.trim()].filter(Boolean).join(" ");
      const problem = explain(res.status, !!text);
      if (!problem.again) return fieldError(problem.text);
      return showProblem(problem.text, { label: "Try again", run: finish ? onFinish : onSend });
    }

    if (payload.context) chat.contextSent = true;
    if (text) chat.answers += 1;
    chat.lastAnswerAt = Date.now();
    $("chat-input").setAttribute("aria-describedby", "chat-error");
    if (isReport(res.data.finalReport)) return showReport(res.data.finalReport);
    // The model was asked for data and wrote data that cannot be read. Nobody
    // is helped by seeing it.
    if (/^(?:```[a-z]*\s*)?\{/i.test(reply) || /"riskProfile"\s*:/.test(reply)) {
      return showProblem("The advisor wrote your report, but it could not be read.", { label: "Try again", run: () => ask("", true) });
    }
    addMessage("assistant", reply);
    if (finish) setStatus("The advisor has another question before the report. Answer it, or press Finish & report again.");
  }

  // ---------- Report -------------------------------------------------------
  function isReport(r) {
    return !!r && typeof r.riskProfile === "string" && typeof r.summary === "string";
  }

  const RISK_CLASS = { Low: "risk-low", Medium: "risk-medium", High: "risk-high" };

  function showReport(report) {
    chat.report = report;
    ["chat-input", "chat-send", "chat-finish"].forEach((id) => { $(id).disabled = true; });
    setStatus("This conversation is finished. Your report is below.");

    const body = $("chat-report-body");
    body.replaceChildren();
    if (options.reportFacts) {
      const facts = el("div");
      facts.innerHTML = options.reportFacts(report);
      body.appendChild(facts);
    }
    body.appendChild(el("p", "chat-report__summary", report.summary));
    const advice = Array.isArray(report.recommendations) ? report.recommendations : [];
    if (advice.length) {
      body.appendChild(el("h3", "chat-report__subtitle", "Recommendations"));
      const list = el("ul", "chat-report__list");
      advice.forEach((r) => {
        const item = el("li");
        item.appendChild(el("strong", "", r.project || "Unnamed"));
        if (RISK_CLASS[r.riskLevel]) item.appendChild(el("span", "defi-chip defi-chip--" + RISK_CLASS[r.riskLevel], r.riskLevel + " risk"));
        if (r.reason) item.appendChild(el("p", "", r.reason));
        list.appendChild(item);
      });
      body.appendChild(list);
    }

    const title = $("chat-report-title");
    title.textContent = "Your risk profile: " + report.riskProfile;
    $("chat-report-error").textContent = "";
    $("chat-report-status").textContent = "";
    $("chat-report").hidden = false;
    goTo(title);
  }

  function restart() {
    chat = null;
    $("chat-messages").replaceChildren();
    clearProblem();
    setStatus("");
    ["chat-input", "chat-send", "chat-finish"].forEach((id) => { $(id).disabled = false; });
    $("chat-input").value = "";
    $("chat-report").hidden = true;
    $("chat-panel").hidden = true;
    // Unticked again: an address that was saved does not have to be sent twice.
    $("chat-consent-checkbox").checked = false;
    $("chat-email-field").hidden = true;
    clearStartErrors();
    $("chat-consent").hidden = false;
    goTo($("chat-consent-title"));
  }

  // ---------- PDF ----------------------------------------------------------
  // Fetched when somebody asks for a PDF. The same files and hashes as the tags
  // in _layouts/dashboard.html, which one section loads up front. Each address is
  // written out, so that scripts/vendor-assets.mjs can check it.
  const pdfReady = () => !!(window.jspdf && window.jspdf.jsPDF);
  const tablesReady = () => pdfReady() && !!(window.jspdf.jsPDF.API && window.jspdf.jsPDF.API.autoTable);

  function loadPdf() {
    const s = document.createElement("script");
    s.src = "/assets/vendor/jspdf/2.5.1/jspdf.umd.min.js?v=2.5.1";
    s.integrity = "sha384-JcnsjUPPylna1s1fvi1u12X5qjY5OL56iySh75FdtrwhO/SWXgMjoVqcKyIIWOLk";
    return added(s);
  }

  function loadPdfTables() {
    const s = document.createElement("script");
    s.src = "/assets/vendor/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js?v=3.8.2";
    s.integrity = "sha384-fCAW/rDWORTbQXSiB7mOg0QtQ5c+r0f544y6XoKjuVva0nMBlCpNUjiFeG5iMdS3";
    return added(s);
  }

  // Resolves once the script has run. One that failed is removed, so that a second try asks again.
  function added(s) {
    return new Promise((resolve, reject) => {
      s.onload = resolve;
      s.onerror = () => { s.remove(); reject(new Error("could not load " + s.src)); };
      document.head.appendChild(s);
    });
  }

  let makingPdf = false;

  async function onDownload() {
    if (!chat || !chat.report || makingPdf) return;
    const report = chat.report;
    makingPdf = true;
    $("chat-report-error").textContent = "";
    $("chat-report-status").textContent = "Making the PDF…";
    let done = false;
    try {
      if (!pdfReady()) await loadPdf();
      if (options.pdfTables && !tablesReady()) await loadPdfTables();
      (options.makePdf || makePdf)(window.jspdf.jsPDF, report);
      done = true;
    } catch (e) {
      console.warn("[advisor] PDF:", e);
    }
    makingPdf = false;
    $("chat-report-status").textContent = done ? "Your PDF download has started." : "";
    if (!done) $("chat-report-error").textContent = "The PDF could not be made. Your report is still here. Press Download PDF to try again.";
  }

  function makePdf(JsPdf, r) {
    const doc = new JsPdf({ unit: "pt", format: "a4" });
    const margin = 48;
    const width  = 595 - margin * 2;
    const bottom = 796;
    let y = margin + 8;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(20);
    doc.text(r.pdfTitle || "Your DeFi Risk Profile Report", margin, y);
    y += 26;

    doc.setFont("helvetica", "normal");
    doc.setFontSize(11);
    doc.setTextColor(100);
    doc.text("Generated " + new Date().toLocaleString() + "  •  defiscoring.com", margin, y);
    y += 24;

    doc.setDrawColor(220);
    doc.line(margin, y, margin + width, y);
    y += 22;

    doc.setTextColor(20);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(13);
    doc.text("Risk profile", margin, y); y += 16;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(12);
    doc.text(r.riskProfile, margin, y); y += 22;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(13);
    doc.text("Summary", margin, y); y += 16;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(11);
    const summaryLines = doc.splitTextToSize(r.summary || "", width);
    doc.text(summaryLines, margin, y);
    y += summaryLines.length * 14 + 14;

    if ((r.recommendations || []).length) {
      if (y > bottom - 60) { doc.addPage(); y = margin; }
      doc.setFont("helvetica", "bold");
      doc.setFontSize(13);
      doc.text("Recommendations", margin, y); y += 16;
      doc.setFontSize(11);
      r.recommendations.forEach(function (rec) {
        const reasonLines = doc.splitTextToSize(rec.reason || "", width);
        if (y + 14 + reasonLines.length * 13 > bottom) { doc.addPage(); y = margin; }
        doc.setFont("helvetica", "bold");
        doc.text((rec.project || "Unnamed") + (RISK_CLASS[rec.riskLevel] ? "  [" + rec.riskLevel + " risk]" : ""), margin, y); y += 14;
        doc.setFont("helvetica", "normal");
        doc.text(reasonLines, margin, y);
        y += reasonLines.length * 13 + 8;
      });
    }

    doc.setFontSize(9); doc.setTextColor(150);
    doc.text("Written by a language model from your answers. It can be wrong and is not financial advice.", margin, 820);
    doc.save("DeFi-Risk-Report-" + new Date().toISOString().slice(0, 10) + ".pdf");
  }

  // ---------- Set-up -------------------------------------------------------
  function mount(given) {
    if (!$("chat-consent")) return;
    options = given || {};
    $("chat-consent-checkbox").addEventListener("change", toggleEmail);
    $("chat-consent").addEventListener("submit", onStart);
    $("chat-start-without").addEventListener("click", () => begin());
    $("chat-form").addEventListener("submit", onSend);
    $("chat-finish").addEventListener("click", onFinish);
    $("chat-report-download").addEventListener("click", onDownload);
    $("chat-report-restart").addEventListener("click", restart);
    // A browser can bring the ticked box back after a reload.
    toggleEmail();
  }

  window.DefiAdvisorChat = { mount };

  if (document.querySelector('[data-advisor="risk"]')) mount();
  // auth.js comes later in the page than this file. The account can also answer
  // after somebody ticked the box.
  document.addEventListener("DOMContentLoaded", () => {
    if (window.DefiAuth) window.DefiAuth.subscribe(offerEmail);
  });
})();
