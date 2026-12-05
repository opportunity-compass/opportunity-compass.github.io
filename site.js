// Mounts the assistant ("Ask about a call") and adds Compass's own checks on top of the
// runtime's consent card. Based on the agentify-website skill's templates/site.js.
// Compass has only read actions, so it has no confirmation dialogs of its own.
import { App } from "./js/app.js";

/**
 * Boots the browser runtime in the "Ask about a call" panel.
 */
export class AssistantMount {
  static GREETING = "Ask about a call, or ask a lab directly. I answer from the published text, with its source. When the answer is not here, I ask the lab's own agent, after you agree, and it may ask the labs it trusts.";

  /**
   * Hosts the assistant may contact: nodes Compass reached and did not block in the
   * visitor's latest search, and that its manifest allows. Worked out by code.
   */
  static trustedHosts() {
    const nodes = App.page?.result?.nodes || [];
    const allowed = new Set((AssistantMount.manifest?.allowed_peers || []).map((o) => new URL(o).host));
    const hosts = nodes.filter((n) => n.state === "live").map((n) => new URL(n.origin).host);
    // Partner sites outside the crawl (another team's site, such as Deadline Desk) come from
    // Compass's own config, never from a node, and still need the visitor's card each time.
    for (const p of App.page?.config?.partnerSites || []) hosts.push(new URL(p.origin).host);
    return new Set(hosts.filter((h) => allowed.has(h)));
  }

  static async start() {
    const status = document.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
    try {
      const { boot } = await import("./runtime/index.js");
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      AssistantMount.engine = booted.engine;
      AssistantMount.manifest = booted.engine.top?.manifest || null;
      AssistantMount.defaultReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = AssistantMount.review;
      AssistantMount.defaultConsent = booted.engine.onConsent;
      booted.engine.onConsent = AssistantMount.consent;
      AssistantMount.modelPicker(booted.engine);
      document.querySelector("#ask-form").addEventListener("submit", AssistantMount.ask);
      document.querySelector("#ask-btn").disabled = false;
      AssistantMount.wireKeyCard();
      AssistantMount.syncKey();
      return booted.engine;
    } catch (error) {
      status.textContent = "The assistant could not load. Search and results still work.";
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  /**
   * Models offered on Otari, the provider the challenge runtime connects by default.
   * Both make tool calls; the first was tested end to end on this site.
   */
  static MODELS = [
    { id: "alibaba/qwen3-32b", label: "Qwen3 32B (recommended, tested on this site)" },
    { id: "alibaba/qwen3.8-flash", label: "Qwen3.8 Flash (the challenge default)" },
  ];

  static MODEL_KEY = "oc-model";

  /**
   * A visible model menu. The choice applies at once (the runtime reads the engine's model
   * on every call), so the visitor keeps the search on the page. Shown only for Otari,
   * whose model names these are; other providers keep the field in AI model settings.
   */
  static modelPicker(engine) {
    const box = document.querySelector("#model-pick-box");
    const select = document.querySelector("#model-pick");
    const note = document.querySelector("#model-pick-note");
    if (!box || !select) return;
    const router = engine.userRouter?.baseUrl || engine.top?.llm?.baseUrl || "";
    const keyed = engine.byokKey && engine.byokKey !== "demo";
    let otari = !keyed;
    try { otari = otari || /(^|\.)otari\.ai$/.test(new URL(router).host); } catch { /* keep */ }
    if (!otari) { box.hidden = true; box.dataset.other = "1"; return; }
    let stored = "";
    try { stored = localStorage.getItem(AssistantMount.MODEL_KEY) || ""; } catch { /* private mode */ }
    const known = AssistantMount.MODELS.map((m) => m.id);
    const current = known.includes(stored) ? stored : known[0];
    select.replaceChildren(...AssistantMount.MODELS.map((m) => {
      const option = document.createElement("option");
      option.value = m.id;
      option.textContent = m.label;
      return option;
    }));
    const apply = (id) => {
      engine.modelOverride = id;
      const field = document.querySelector("#ns-model");
      if (field) field.value = id;
    };
    select.value = current;
    apply(current);
    select.addEventListener("change", () => {
      apply(select.value);
      try { localStorage.setItem(AssistantMount.MODEL_KEY, select.value); } catch { /* not kept */ }
      note.classList.remove("ask-note-warn");
      note.textContent = `Now using ${select.options[select.selectedIndex].text.replace(/ \(.*/, "")}. Ask again.`;
    });
    // A provider error in the chat points the visitor to the menu, in plain words.
    const msgs = document.querySelector("#agent-app");
    new MutationObserver(() => {
      const last = [...document.querySelectorAll("#ns-msgs .ns-msg")].pop();
      if (!last || !/LLM HTTP 5\d\d|upstream providers failed/i.test(last.textContent)) return;
      if (note.dataset.warned === last.textContent) return;
      note.dataset.warned = last.textContent;
      const other = select.options[(select.selectedIndex + 1) % select.options.length];
      note.textContent = `The provider could not run ${select.value} just now. Pick "${other.text.replace(/ \(.*/, "")}" in this menu and ask again.`;
      note.classList.add("ask-note-warn");
      select.focus();
    }).observe(msgs, { childList: true, subtree: true, characterData: true });
  }

  /**
   * True when the engine has no usable key. The runtime decides; this only reads it.
   */
  static lacksKey(engine) {
    return !engine.mockLLM && !engine.publisherFundedLLM
      && (!engine.byokKey || engine.byokKey === "demo");
  }

  /**
   * Shows the assistant for what it is now. Without a key there is one card that says why a
   * key is needed; the question form and the model menu stay hidden and the settings stay
   * closed until the visitor opens them. Run again after a key is saved.
   */
  static syncKey() {
    const engine = AssistantMount.engine;
    const needsKey = AssistantMount.lacksKey(engine);
    const had = AssistantMount.needsKey;
    AssistantMount.needsKey = needsKey;
    const $ = (sel) => document.querySelector(sel);
    $("#assistant").dataset.key = needsKey ? "none" : "ready";
    $("#key-card").hidden = !needsKey;
    $("#ask-form").hidden = needsKey;
    $("#model-pick-box").hidden = needsKey || $("#model-pick-box").dataset.other === "1";
    const status = $("#assistant-status");
    status.hidden = needsKey;
    status.textContent = needsKey ? "" : "Assistant ready.";
    if (needsKey) {
      // The runtime opens its settings when there is no key; the card is the way in instead.
      $("#assistant-settings").open = false;
      const first = document.querySelector("#ns-msgs .ns-msg.bot");
      if (first && !first.dataset.keyless) {
        first.dataset.keyless = "1";
        first.textContent = "Chat opens when an AI is connected. Searching and the results above work without one.";
      }
    } else if (had !== false) {
      AssistantMount.greet();
    }
  }

  /**
   * The card's buttons press the runtime's own buttons, so the key logic stays in the runtime.
   */
  static wireKeyCard() {
    const root = document.querySelector("#agent-app");
    const pairs = [["#key-otari", "#ns-connect-otari"], ["#key-openrouter", "#ns-connect-openrouter"]];
    for (const [mine, theirs] of pairs) {
      const button = document.querySelector(mine);
      const real = root.querySelector(theirs);
      if (!real) continue;
      button.hidden = false;
      button.addEventListener("click", () => real.click());
    }
    document.querySelector("#key-paste").addEventListener("click", () => {
      const details = document.querySelector("#assistant-settings");
      details.open = true;
      const field = root.querySelector("#ns-key");
      details.scrollIntoView({ block: "center", behavior: "auto" });
      field?.focus();
    });
    // A saved key changes the page without a reload.
    root.querySelector("#ns-apply")?.addEventListener("click", () => {
      for (const wait of [400, 1500, 4000]) setTimeout(() => AssistantMount.syncKey(), wait);
    });
  }

  /**
   * A question was asked while no key exists: bring the visitor to the card, not a hidden form.
   */
  static showKeyCard() {
    const card = document.querySelector("#key-card");
    card.scrollIntoView({ block: "center", behavior: "auto" });
    card.classList.remove("attn");
    void card.offsetWidth;
    card.classList.add("attn");
    card.querySelector("button:not([hidden])")?.focus();
  }

  static greet() {
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first) first.textContent = AssistantMount.GREETING;
  }

  /**
   * Send the visitor's question about the selected call through the runtime's chat.
   */
  static ask(event) {
    event.preventDefault();
    const note = document.querySelector("#ask-note");
    const id = document.querySelector("#ask-call").value;
    const question = document.querySelector("#ask-question").value.trim();
    if (!question) {
      note.textContent = "Type a question first.";
      document.querySelector("#ask-question").focus();
      return;
    }
    if (AssistantMount.needsKey && !AssistantMount.engine.byokKey) {
      note.textContent = "Your question is kept. Connect an AI below, then ask again.";
      note.classList.add("ask-note-warn");
      AssistantMount.showKeyCard();
      return;
    }
    note.textContent = "";
    note.classList.remove("ask-note-warn");
    App.page.selectCall(id || null);
    const input = document.querySelector("#ns-input");
    const send = document.querySelector("#ns-send");
    if (!input || !send || input.disabled) {
      note.textContent = "The assistant is busy. Wait for its answer, then ask again.";
      return;
    }
    input.value = id ? `About ${id}: ${question}` : question;
    const router = AssistantMount.engine.userRouter?.baseUrl || AssistantMount.manifest?.llm_router?.base_url || "";
    let host = "your AI provider";
    try { host = new URL(router).host; } catch { /* keep the generic name */ }
    App.page.addReceipt({
      kind: "llm", to: host, to_label: "your AI provider", via: null, consent: "sent",
      request: id ? `${input.value} — plus the public data of ${id} when the assistant reads it.` : input.value,
      result: "Your profile is not part of it: the assistant cannot read it.",
    });
    send.click();
    document.querySelector("#ask-question").value = "";
  }

  static async review(items) {
    const confirmed = await AssistantMount.defaultReview(items);
    AssistantMount.keepFocusInChat();
    return confirmed;
  }

  /**
   * Before the assistant (or a node it asks) contacts any origin: decline by code what
   * Compass does not trust or what looks like personal data, otherwise show the runtime's
   * card. Every decision goes into the receipt. "Always allow" counts as one allow, so each
   * later call is shown and logged too.
   */
  /**
   * A phone number, not a date or a year range: "after 2027-01-15", "2027-2028" and
   * "31.01.2027" are dates the assistant may ask about.
   */
  static looksLikePhone(text) {
    const withoutDates = String(text)
      .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ")
      .replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g, " ")
      .replace(/\b(19|20)\d{2}\s?[-–/]\s?(19|20)?\d{2}\b/g, " ");
    return /(\+\d[\d\s().-]{7,}\d)|\b\d[\d\s().-]{8,}\d\b/.test(withoutDates);
  }

  static async consent(info) {
    const text = String(info.requestText || "");
    const host = String(info.peerOrigin || "");
    let auto = null;
    if (!AssistantMount.trustedHosts().has(host)) {
      auto = "Compass did not reach this node in your search, or blocked it.";
    } else if (/[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(text) || AssistantMount.looksLikePhone(text)) {
      auto = "The request looked like it contained personal data.";
    }
    const row = {
      kind: "assistant", to: host, to_label: String(info.peerLabel || host).slice(0, 80), via: "Assistant",
      request: text.slice(0, 400), consent: auto ? "auto-declined" : null, result: auto,
    };
    App.page.addReceipt(row);
    if (auto) return "decline";
    const answer = AssistantMount.defaultConsent(info);
    AssistantMount.focusConsentCard();
    const decision = await answer;
    row.consent = decision === "decline" ? "declined" : "allowed";
    App.page.renderReceipt();
    AssistantMount.keepFocusInChat();
    return decision === "always" ? "allow" : decision;
  }

  static focusConsentCard() {
    const cards = document.querySelectorAll("#ns-msgs .ns-consent");
    const card = cards[cards.length - 1];
    const title = card ? card.querySelector(".ns-consent-title") : null;
    if (!title) return;
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", title.textContent);
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest("#agent-app") && !active.closest("#ask-form")) return;
    title.tabIndex = -1;
    title.focus();
  }

  static keepFocusInChat() {
    if (document.activeElement === document.body || document.activeElement === null) {
      document.querySelector("#ask-question")?.focus();
    }
  }
}

if (typeof window !== "undefined") {
  await AssistantMount.start();
}
