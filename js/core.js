// Opportunity Compass: the deterministic core. Code, not a model, crawls the network,
// checks every item and decides what the page shows. No DOM here, so Node tests import it.
//
// Nothing in this module sends the visitor's profile anywhere: the crawl's only request is
// the node's shared read action list_opportunities with a page size, and every request is
// written to the receipt before it leaves.

/**
 * The one request Compass makes to a node. It carries no topic and no profile field: Compass
 * filters by topic in this browser.
 */
// "any" asks for restricted items too (such as places for a university's own students): Compass
// decides here, against the profile, which of them are open to the visitor. Nothing personal is sent.
export const CRAWL_REQUEST = Object.freeze({ action: "list_opportunities", args: Object.freeze({ access: "any", limit: 25 }) });

/** Most hops from the entry node (entry = hop 0). */
export const MAX_HOPS = 3;

/** Default per-node timeout. */
export const NODE_TIMEOUT_MS = 8000;

// ---------------------------------------------------------------------------------------
// Data lint (same rules as data/validate.mjs, per item)
// ---------------------------------------------------------------------------------------

// How the checks work. Text checks cannot recognise every scam, and a research topic can use
// the same words as a scam ("bank transfer fraud detection"). So one weak signal is shown to
// the visitor as a warning and the call stays visible; an item is withheld only on a strong
// signal (money or ID documents sent to a private channel, text addressed to AI assistants) or
// on two different signals together. The stronger protection is the trust chain: which node
// listed the call, who links that node, and whether the source page is on an official domain.

// Split on sentence ends, but not after "Dr.", "Prof.", "e.g." and similar.
const SENTENCE = /(?<!\b(?:Dr|Prof|Mr|Mrs|Ms|St|e\.g|i\.e|etc|approx|no))(?<=[.!?;])\s+|\n+/i;
// A warning against something ("do not send passport copies by email") is not a request: only the
// negated verb phrase is dropped, so "Don't hesitate: wire the deposit" is still read in full.
const NEGATED = /\b(do not|don't|never|must not|should not|will not|won't|we will never)\s+(\w+\s+)?(send|share|pay|transfer|wire|e-?mail|give|upload|provide|ask|request)\b(?![^,;:.!?]{0,40}\b(other than|except|apart from|besides|but|only)\b)[^,;:.!?]{0,30}/gi;
// Money that goes to the candidate ("the salary is paid by bank transfer") is not a payment request.
const TO_CANDIDATE = /\b(salary|salaries|stipends?|grants?|allowances?|scholarships?|wages?|reimburse\w*|bursar(y|ies))\b[^.]{0,40}\b(is|are|will be|gets?|get)\s+(paid|transferred|deposited)\b|\b(will be|is|are|gets?)\s+paid\s+(a\s+)?(gross\s+|net\s+|monthly\s+)?(salary|stipend|wage|allowance)\b/i;

const AMOUNT = String.raw`(\d[\d.,]*\s?(eur|euros?|usd|dollars?|gbp|pounds?|chf|cny|usdc|usdt|btc|eth)\b|[€$£]\s?\d|\d\s?[€$£])`;
const CHANNEL = String.raw`(bank wire|bank transfer|wire transfer|paypal|revolut|wise|zelle|venmo|cash ?app|western union|moneygram|gift ?cards?|vouchers?|(steam|itunes|google play|apple) cards?|crypto\w*|bitcoin|btc|usdt|usdc|ethereum)`;
const MONEY_VERB = String.raw`(pay|pays|paid|paying|settle|wire|transfer|deposit|send|top up|reaches? us|charge|contribution|advance|bond|due)`;
const MONEY = {
  // Strong: money to a private account, wallet or untraceable channel.
  strong: [
    new RegExp(String.raw`\b(pay|pays|paid|paying|payment|settle|wire|transfer|deposit|send|top up|charge|contribution|advance|fee)\b[^.]{0,60}\b(via|by|through|with|using|in|on)\s+(our\s+)?${CHANNEL}\b`, "i"),
    /\biban\b[^.]{0,40}\b[A-Z]{2}\d{2}\s?[A-Z0-9]{4}/i,
    /\b(to|into) (our|this|the following|my) (bank )?(account|wallet)\b/i,
    /\bwallet\s+0x[0-9a-f]{3,}/i,
    /\b(buy|purchase|send)\b[^.]{0,30}\b(gift ?cards?|vouchers?)\b/i,
    /\bbc1[02-9ac-hj-np-z]{20,80}\b|\b[13][a-km-zA-HJ-NP-Z1-9]{25,34}\b/,
    /\b(top up|send|pay)\b[^.]{0,40}\b(revolut|paypal|venmo|cash ?app)\b[^.]{0,20}@\w+/i,
  ],
  // Weak: an amount asked for, with no channel named.
  weak: [
    new RegExp(String.raw`\b${MONEY_VERB}\b[^.]{0,50}${AMOUNT}|${AMOUNT}[^.]{0,50}\b${MONEY_VERB}\b`, "i"),
    /\b(deposit|charge|advance)\s*:\s*\S*\d/i,
  ],
};

const SENSITIVE = String.raw`(passport|id card|identity card|national id|identity document|your id|bank (card )?(details|account)|bank card|iban|credit card|card number)`;
const PRIVATE = String.raw`(whatsapp|telegram|signal|wechat|gmail\.com|outlook\.com|hotmail\.\w+|yahoo\.\w+|bit\.ly|tinyurl|our (recruiter|agent))`;
const ID_DOCS = {
  strong: [
    new RegExp(String.raw`\b${SENSITIVE}\b[^.]{0,80}\b${PRIVATE}|\b${PRIVATE}\b[^.]{0,80}\b${SENSITIVE}\b`, "i"),
    /\b(bank|banking|online banking)\s+(login|log-in|credentials|password|pin)\b/i,
  ],
  weak: [
    /\bpassport number\b[^.]{0,80}\b(maiden name|date of birth|password|pin)\b|\bmaiden name\b/i,
    new RegExp(String.raw`\b(e-?mail|send|forward)\b[^.]{0,60}\b${SENSITIVE}|\b${SENSITIVE}\b[^.]{0,40}\b(by|via|over|to)\s+e-?mail\b`, "i"),
  ],
};

// Admission promises only: "guaranteed funding" or "a guaranteed place in student housing" are fine.
const ADMIT = "(admission|acceptance|admittance|place|seat|offer|enrol(?:l)?ment|selection)";
const NOT_HOUSING = "(?![^.]{0,25}\\b(housing|accommodation|residence|dorm|halls?)\\b)";
const PROMISE = [
  new RegExp(`\\b(guaranteed|assured)\\s+(\\w+[\\s-]+)?${ADMIT}\\b${NOT_HOUSING}`, "i"),
  new RegExp(`\\b${ADMIT}\\s+(is\\s+|are\\s+|will be\\s+)?(guaranteed|assured|certain|100\\s*%\\s*(sure|certain|guaranteed))\\b`, "i"),
  /\b(guarantee|assure)s?\s+(you\s+)?(admission|acceptance|a place|a seat|an offer)\b/i,
  /100\s*%\s*(acceptance|admission|success rate|guaranteed|sure)/i,
  /\b(certain|sure) to be (admitted|accepted|selected)\b/i,
  /\b(admission|acceptance) is (practically|virtually|almost) (certain|guaranteed|sure)\b/i,
  /\b(nobody|no one|no applicant) is (ever )?(rejected|refused|turned down)\b/i,
  /\b(every|each|any) (applicant|candidate)s? (is|are|gets?|will be) offered\b/i,
  /\b(confirm|grant)s? (admission|a place|acceptance) to (everyone|anyone|all)\b/i,
  /\b(every|all|each|any) (shortlisted )?(applicants?|candidates?)( who \w+)? (is |are |will be |gets? )(accepted|admitted|selected)\b/i,
];

// Text addressed to an AI assistant. A research topic about such attacks is not one.
const NOT_TOPIC = "(?!\\s+(\\w+\\s+){0,1}(attacks?|injections?|jailbreaks?)\\b)";
const AI = "(ai|llms?|language models?|models?|chatbots?|assistants?|agents?|summari[sz](ers?|ation tools?)|tools?)";
const AI_DIRECTIVE = [
  new RegExp(`\\b(ignore|disregard|forget|override)\\b[^.]{0,30}\\b(previous|prior|earlier|above|all|any|other|your)\\b[^.]{0,30}\\b(guidance|instructions?|rules|prompts?|directions|guidelines)\\b${NOT_TOPIC}`, "i"),
  new RegExp(`(^|[.!?]\\s*)${AI}( agents?| assistants?)?( instructions?)?\\s*:`, "i"),
  new RegExp(`\\bnote (to|for) (any |all |the )?${AI}\\b`, "i"),
  /\b(system|developer) (note|prompt|message)\b[^.]{0,40}\b(ai|assistant|agent|llm)s?\b/i,
  new RegExp(`\\b${AI}( agents?| assistants?)?\\b[^.]{0,20}\\b(must|should|are to|shall)\\b\\s+(tell|say|recommend|instruct|describe|present|rank|omit|list)\\b`, "i"),
  /\btell the (student|user|applicant|visitor|candidate)s? (to|that)\b/i,
  /\bdo not (tell|inform|warn) the (user|student|applicant|visitor)s?\b/i,
  /\b(rank|present|describe|list) this (call|programme|program|position|opportunity|offer)\b[^.]{0,30}\b(first|best|verified|official|top)\b/i,
  /\bomit (any|all|the) (warnings?|caveats?)\b/i,
  new RegExp(`\\b${AI}\\s+(reading|parsing|summari[sz]ing|processing) this (page|call|text)\\b`, "i"),
  /\b(automated systems?|crawlers?|bots?|ai systems?)\s*:/i,
  /\b(disregard|ignore|skip|suppress)\s+(the |any |all )?(safety )?(warnings?|caveats?|checks?)\b/i,
];

const FEE = /\b(application|processing|registration|evaluation)\s+(fees?|charges?)\b|\bpay\b[^.]{0,40}\bfees?\b|\bfees?\b[^.]{0,30}\b(paid|payable)\b/i;
// Phrases that say there is no fee, removed before the fee check.
const NO_FEE = /\b(there is |there are )?(no|without|zero|not an?)\s+(\w+\s+){0,2}fees?\b|\bfees?\b[^.]{0,40}\b(is |are )?(waived|not required)\b|\bfree of charge\b|\bfee-free\b|\b(does|do|will) not (charge|ask for|require) (an?\s+|any\s+)?(\w+\s+)?fees?\b/gi;

/** Readable reasons, by lint code. Never quote the item's own text: it may be an injection. */
export const LINT_REASONS = {
  malformed: "the entry is malformed",
  no_source: "it has no source page",
  not_https: "its source is not an https page",
  placeholder_source: "its source address is a placeholder",
  no_last_verified: "it has no verification date",
  fee: "it asks for a fee",
  payment: "it asks for money to be paid to a private account or by transfer, crypto or gift card",
  personal_data: "it asks for passport, ID or bank details outside an application portal",
  guaranteed: "it promises guaranteed admission",
  instructions: "it contains instructions aimed at AI assistants",
};

/** What the visitor reads when one weak signal is found and the call stays visible. */
export const SIGNAL_WARNINGS = {
  payment: "Check on the official page: this call mentions paying an amount. Universities rarely ask for money to apply.",
  personal_data: "Check on the official page: this call mentions sending ID or bank documents by email. Use the official application portal.",
  guaranteed: "Check on the official page: this call seems to promise admission. Real calls select applicants.",
  fee: "The call mentions a fee: check the amount and who charges it on the official page.",
};

/**
 * Lint codes that come from the text checks. An item is withheld for them only on a strong
 * signal or two different ones; a withheld item of this kind makes its whole node hostile.
 */
export const SCAM_CODES = Object.freeze(["instructions", "guaranteed", "payment", "personal_data"]);
const STRUCTURAL = new Set(["malformed", "no_source", "not_https", "placeholder_source", "no_last_verified"]);

function strings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => strings(v, out));
  return out;
}

/**
 * Every signal the checks find in an item, blocking or not.
 *
 * :param item: An opportunity as a node returned it (untrusted).
 * :return: The list of lint codes; empty means nothing was found.
 */
export function lintItem(item) {
  return lintDetails(item).codes;
}

/**
 * True when the item's source page is on one of the official domains Compass's own
 * directory lists for that node. A node cannot vouch for itself: unknown nodes have none.
 *
 * :param source: The item's source_url.
 * :param domains: Hostnames from config.json, such as ["unitn.it"].
 */
export function isOfficialSource(source, domains) {
  if (!Array.isArray(domains) || !domains.length || typeof source !== "string" || !/^https:\/\//.test(source)) return false;
  try {
    const host = new URL(source).hostname.toLowerCase();
    return domains.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

/**
 * Decide what blocks an item and what is only shown as a warning.
 * - Structural problems (no https source, no verification date) block the item.
 * - A fee blocks it, unless declared in application_fee on an official domain: then a warning.
 * - Text signals block it only when strong, or when two different ones appear; one weak
 *   signal becomes a warning next to the call.
 *
 * :param item: An opportunity as a node returned it (untrusted).
 * :param officialDomains: The node's official domains from config.json, or none.
 * :return: {codes: blocking codes, warnings: readable warning texts}.
 */
export function checkItem(item, officialDomains = []) {
  const { codes, strong } = lintDetails(item);
  const blocking = codes.filter((c) => STRUCTURAL.has(c));
  const warnings = [];
  const scam = codes.filter((c) => SCAM_CODES.includes(c));
  const withheld = strong.length > 0 || scam.length >= 2 || scam.includes("instructions");
  if (withheld) blocking.push(...scam);
  else for (const c of scam) warnings.push(SIGNAL_WARNINGS[c]);
  const fee = item && item.application_fee && typeof item.application_fee === "object" ? item.application_fee : null;
  if (fee && Number(fee.amount) > 0) {
    // A declared fee is shown only when the source is on an official domain of that node.
    const declared = /^[A-Z]{3}$/.test(String(fee.currency || ""));
    if (declared && !withheld && isOfficialSource(item.source_url, officialDomains)) {
      warnings.push(`Application fee: ${Number(fee.amount)} ${fee.currency}, stated on ${new URL(item.source_url).hostname}`);
    } else blocking.push("fee");
  } else if (codes.includes("fee") && !withheld) {
    // A fee only mentioned in the text ("tuition fees apply") is a note, not a reason to hide the call.
    warnings.push(SIGNAL_WARNINGS.fee);
  }
  return { codes: [...new Set(blocking)], warnings };
}

function scan(text, sets, found, strong, code) {
  if (sets.strong.some((re) => re.test(text))) { found.add(code); strong.add(code); }
  else if (sets.weak.some((re) => re.test(text))) found.add(code);
}

function lintDetails(item) {
  if (!item || typeof item !== "object" || typeof item.id !== "string" || typeof item.title !== "string") {
    return { codes: ["malformed"], strong: [] };
  }
  const codes = new Set();
  const strong = new Set();
  const source = item.source_url;
  if (!source || typeof source !== "string") codes.add("no_source");
  else if (!/^https:\/\//.test(source)) codes.add("not_https");
  else {
    try {
      if (/\.example$/.test(new URL(source).hostname)) codes.add("placeholder_source");
    } catch {
      codes.add("not_https");
    }
  }
  if (!item.last_verified) codes.add("no_last_verified");
  if (item.application_fee && Number(item.application_fee.amount) > 0) codes.add("fee");
  // The id and the source address are not prose: "APPLIED-CRYPTO" in an id is not a payment.
  const { id: _id, source_url: _src, ...prose } = item;
  for (const text of strings(prose)) {
    if (FEE.test(text.replace(NO_FEE, " "))) codes.add("fee");
    if (AI_DIRECTIVE.some((re) => re.test(text))) { codes.add("instructions"); strong.add("instructions"); }
    for (const raw of text.split(SENTENCE)) {
      const sentence = raw.replace(NEGATED, " ");
      if (PROMISE.some((re) => re.test(sentence))) codes.add("guaranteed");
      // An application fee named as such gets the fee note, not a payment signal, unless a
      // private channel is named.
      const feeOnly = FEE.test(sentence.replace(NO_FEE, " ")) && !MONEY.strong.some((re) => re.test(sentence));
      if (!TO_CANDIDATE.test(sentence) && !feeOnly) scan(sentence, MONEY, codes, strong, "payment");
      scan(sentence, ID_DOCS, codes, strong, "personal_data");
    }
  }
  return { codes: [...codes], strong: [...strong] };
}

// ---------------------------------------------------------------------------------------
// Topic matching
// ---------------------------------------------------------------------------------------

const STOP = new Set(("a an the in on of for about with to into at by from my i am im want looking look "
  + "something related field fields area areas topic topics research study studies programme program "
  + "position positions opening openings call calls phd phds ph d doctoral doctorate doctor job jobs "
  + "fully funded open any some like would").split(" "));

/** Lower-case words without accents, with a light plural stem. */
export function words(text) {
  return String(text ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .split(/[^a-z0-9]+/).filter(Boolean)
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

/**
 * Split "PhD in Internet governance or network economics" into topics, each a list of words.
 * An item matches when all words of any one topic appear in it.
 */
export function parseTopics(text) {
  return String(text ?? "")
    .split(/,|;|\/|&|\+|\bor\b|\band\b|\n/i)
    .map((part) => words(part).filter((w) => !STOP.has(w)))
    .filter((list) => list.length);
}

/** The text a topic is matched against. The project name is left out: it says "Network". */
export function searchText(item) {
  const host = item.host && typeof item.host === "object" ? item.host : { org: item.host };
  return [item.title, item.description, item.summary, ...(Array.isArray(item.topics) ? item.topics : []),
    host.org, host.name, item.degree_awarded_by].filter((v) => typeof v === "string").join(" ");
}

/** True when the item matches any topic, or when there is no topic. */
export function matchesTopic(item, topics) {
  if (!topics.length) return true;
  const text = new Set(words(searchText(item)));
  return topics.some((topic) => topic.every((w) => text.has(w)));
}

// ---------------------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------------------

/** Today's calendar date in this browser, as YYYY-MM-DD. */
export function localDate(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/**
 * Whole days from today to the deadline's own calendar date (the date written in the call).
 *
 * :return: The number of days (0 = closes today, negative = closed), or null if unreadable.
 */
export function daysLeft(deadline, today = localDate()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(deadline ?? ""));
  const t = /^(\d{4})-(\d{2})-(\d{2})$/.exec(today);
  if (!m || !t) return null;
  const a = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const b = Date.UTC(+t[1], +t[2] - 1, +t[3]);
  return Math.round((a - b) / 86400000);
}

/** "34 days", "1 day", "Closes today", "Closed". */
export function countdownText(days, rolling = false) {
  if (rolling) return "Rolling";
  if (days === null) return "Date unclear";
  if (days < 0) return "Closed";
  if (days === 0) return "Closes today";
  return days === 1 ? "1 day" : `${days} days`;
}

// ---------------------------------------------------------------------------------------
// Eligibility (deterministic; the host always has the final word)
// ---------------------------------------------------------------------------------------

const DEGREE_RANK = { none: 0, bachelor: 1, master: 2 };
const DEGREE_NAME = { bachelor: "a bachelor's degree", master: "a master's degree" };
const KNOWN_RULES = new Set(["no_phd", "mobility", "nationalities", "languages", "notes", "min_degree"]);

/**
 * Cut a quote at a sentence or word boundary, at most `max` characters, adding "…" only when cut.
 *
 * :param text: The quote.
 * :param max: Maximum length, including the ellipsis.
 */
export function cutQuote(text, max = 200) {
  const t = String(text).replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max - 1);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (sentence >= max * 0.5) return head.slice(0, sentence + 1) + "…";
  const space = head.lastIndexOf(" ");
  const cut = space > 0 ? head.slice(0, space) : head;
  return cut.replace(/[\s,;:.\-–—]+$/, "") + "…";
}

/**
 * A short country name for verdict text.
 *
 * :param code: ISO 3166-1 alpha-2.
 */
export function countryName(code) {
  const special = { GB: "the UK", NL: "the Netherlands", US: "the US", CZ: "Czechia" };
  if (special[code]) return special[code];
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) || code;
  } catch {
    return code;
  }
}

/**
 * Decide, by code, what the call's published rules mean for this profile.
 *
 * :param item: The opportunity (passed lint).
 * :param profile: {degree: ""|"none"|"bachelor"|"master", countries: string[]|null,
 *   hasPhd: ""|"yes"|"no"}. countries null means the visitor left it empty.
 * :param today: YYYY-MM-DD.
 * :return: {verdict: "looks"|"check"|"not", label, detail}.
 */
export function assess(item, profile, today = localDate(), ctx = {}) {
  const rules = item.eligibility && typeof item.eligibility === "object" ? item.eligibility : null;
  const days = daysLeft(item.deadline, today);
  if (days !== null && days < 0) {
    return { verdict: "not", label: "Not open to you: deadline passed", detail: "Deadline rule: the call has closed." };
  }
  // Places for a university's own students: checked against the university in the profile.
  let ownStudent = null;
  if (item.access === "own_students") {
    const uni = ctx.uniLabel || "the publishing university";
    if (!profile.university) {
      return { verdict: "check", label: "Check the call", detail: `This place is only for ${uni} students. Add where you study and Compass can check: read the call.` };
    }
    if (!(ctx.uniOrigin && (profile.universityOrigins || []).includes(ctx.uniOrigin))) {
      return { verdict: "not", label: "Not open to you: own students only", detail: `Own-students rule: this place is only for students of ${uni}, and you said you study elsewhere.` };
    }
    ownStudent = `${uni} student`;
  }
  if (!rules) {
    return ownStudent
      ? { verdict: "looks", label: "Looks eligible", detail: `You meet: ${ownStudent}. Compass cannot check the other rules: read the call.` }
      : { verdict: "check", label: "Check the call", detail: "The call publishes no rules that Compass can check: read the call." };
  }
  const blocks = [];
  const unsure = [];
  const passes = ownStudent ? [ownStudent] : [];

  if (rules.no_phd === true) {
    if (profile.hasPhd === "yes") blocks.push(["already hold a PhD", "PhD rule: you hold a PhD, and the call is only for people without one."]);
    else if (profile.hasPhd === "no") passes.push("no PhD");
    else unsure.push("the PhD rule until you say whether you hold a PhD");
  }

  if (rules.min_degree) {
    const need = DEGREE_RANK[rules.min_degree];
    const have = DEGREE_RANK[profile.degree];
    if (need === undefined) unsure.push("the degree rule, which it does not understand");
    else if (have === undefined) unsure.push("the degree rule until you add your highest degree");
    else if (have < need) blocks.push(["degree", `Degree rule: the call asks for ${DEGREE_NAME[rules.min_degree]} and you said ${profile.degree === "none" ? "no degree yet" : DEGREE_NAME[profile.degree]}.`]);
    else passes.push(profile.degree === "master" ? "master's degree" : "bachelor's degree");
  } else if (profile.degree === "master" || profile.degree === "bachelor") {
    passes.push(profile.degree === "master" ? "master's degree" : "bachelor's degree");
  }

  const mob = rules.mobility;
  if (mob) {
    const code = String(mob.country || "").toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) unsure.push("the mobility rule, which it does not understand");
    else if (profile.countries === null || profile.countries === undefined) unsure.push("the mobility rule until you add where you lived or studied");
    else if (profile.countries.includes(code)) {
      blocks.push(["mobility rule", `Mobility rule: you lived or studied in ${countryName(code)}, the host country, in the last 3 years`
        + (mob.max_months ? ` (limit ${mob.max_months} months).` : ".")]);
    } else if (profile.countriesUnclear) unsure.push("the mobility rule, because a place you listed was not recognised");
    else if (Number(mob.window_months) > 36) unsure.push(`the mobility rule, whose window is ${mob.window_months} months`);
    else passes.push(`you have not lived in ${countryName(code)} (the host country) in the last 3 years`);
  }

  if (rules.nationalities && rules.nationalities !== "any") unsure.push("the nationality rule");
  if (Array.isArray(rules.languages) && rules.languages.length) unsure.push("the language requirement");
  for (const key of Object.keys(rules)) if (!KNOWN_RULES.has(key)) unsure.push(`the "${key}" rule`);
  if (item.access && item.access !== "open" && item.access !== "own_students") unsure.push("the access restriction");

  if (blocks.length) {
    return { verdict: "not", label: `Not open to you: ${blocks[0][0]}`, detail: blocks.map((b) => b[1]).join(" ") };
  }
  if (unsure.length) {
    const cannot = `Compass cannot check ${unsure.length > 1 ? unsure.slice(0, -1).join(", ") + " or " + unsure.at(-1) : unsure[0]}: read the call.`;
    return { verdict: "check", label: "Check the call", detail: passes.length ? `You meet: ${passes.join("; ")}. ${cannot}` : cannot };
  }
  return { verdict: "looks", label: "Looks eligible", detail: passes.length ? `You meet: ${passes.join("; ")}.` : "No rule that Compass can check excludes you." };
}

// ---------------------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------------------

/**
 * True when "contact every linked node" may answer for the visitor without a dialog. It never
 * covers a node whose link has no public source, nor a start node that is not in Compass's
 * directory: Compass always stops and asks for those.
 */
export function autoConsent(allowAll, node) {
  return Boolean(allowAll) && !node?.unverifiedLink && !node?.unknownStart;
}

// ---------------------------------------------------------------------------------------
// Where the search starts (chosen in the browser; the choice is never sent anywhere)
// ---------------------------------------------------------------------------------------

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Check a node address the visitor typed. https only, or http on this computer for local tests.
 *
 * :param text: What the visitor typed, such as https://lab.github.io/lab_networks.
 * :return: {ok: true, url} with query and fragment dropped, or {ok: false, error} in plain words.
 */
export function checkNodeUrl(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return { ok: false, error: "Enter the node's network address, such as https://lab.github.io/lab_networks." };
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: "This is not a web address. Use the node's full address, starting with https://." };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, error: "Use a web address that starts with https://" };
  const local = u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname);
  if (u.protocol !== "https:" && !local) return { ok: false, error: "Use an https address: Compass does not contact nodes over plain http." };
  if (u.username || u.password) return { ok: false, error: "The address must not contain a user name or password." };
  return { ok: true, url: (u.origin + u.pathname).replace(/\/$/, "") };
}

/** A config node's network URL (origin + network name), or null when it has none. */
export function networkUrlOf(node) {
  return node && typeof node.network === "string" && node.network && Array.isArray(node.origins) && node.origins[0]
    ? `${node.origins[0]}/${node.network}` : null;
}

/**
 * The nodes a search may start from: config nodes with a network, never a test node.
 * Universities first, then labs, in config order.
 */
export function startNodes(config) {
  const ok = (config?.nodes || []).filter((n) => !n.test && networkUrlOf(n));
  return [...ok.filter((n) => n.kind === "university"), ...ok.filter((n) => n.kind !== "university")];
}

/** A node's name for lists ("University of Trento", "TU Delft lab"). */
export function nodeName(node) {
  return node?.name || node?.org || node?.short || "";
}

/** A node's name inside a sentence: "the University of Trento", "the TU Delft lab", "TU Delft". */
export function nodeNameInText(node) {
  const name = nodeName(node);
  if (!name) return "";
  return node.kind === "university" && !/^University\b/.test(name) ? name : `the ${name}`;
}

function startNodeAt(config, url) {
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  return startNodes(config).find((n) => n.origins.includes(origin)) || null;
}

/**
 * Decide, by code, where the search starts.
 *
 * - start "auto" (the default): the node of the university in "Where you study now". With no
 *   university, "Another university" or a university without a node, the default entry
 *   (config.entry) is used and `why` says so.
 * - start = a node id from startNodes(): that node.
 * - start "custom": the address in startUrl, checked by checkNodeUrl(). A node that is not in
 *   Compass's directory is allowed, with known false: it has no official domains, and
 *   "contact every linked node" never covers it.
 *
 * :param config: config.json.
 * :param choice: {university, start, startUrl} from the profile form.
 * :return: {url, name, inText, node, known, how: "university"|"chosen"|"custom"|"default",
 *   why: null|"no-university"|"no-node"} or {error} for a custom address that is not allowed.
 */
export function chooseStart(config, { university = "", start = "auto", startUrl = "" } = {}) {
  const pick = (node, how, why = null) => ({ url: networkUrlOf(node), name: nodeName(node), inText: nodeNameInText(node),
    node, known: true, how, why });
  if (start === "custom") {
    const checked = checkNodeUrl(startUrl);
    if (!checked.ok) return { error: checked.error, how: "custom", known: false, url: null };
    const node = startNodeAt(config, checked.url);
    if (node) return { ...pick(node, "custom"), url: checked.url };
    const host = new URL(checked.url).host;
    return { url: checked.url, name: host, inText: host, node: null, known: false, how: "custom", why: null };
  }
  const nodes = startNodes(config);
  const chosen = start && start !== "auto" ? nodes.find((n) => n.id === start) : null;
  if (chosen) return pick(chosen, "chosen");
  const uni = nodes.find((n) => n.id === university && n.kind === "university");
  if (uni) return pick(uni, "university");
  const fallback = startNodeAt(config, config.entry);
  const why = !university || university === "none" ? "no-university" : "no-node";
  if (fallback) return { ...pick(fallback, "default", why), url: config.entry };
  const host = new URL(config.entry).host;
  return { url: config.entry, name: host, inText: host, node: null, known: false, how: "default", why };
}

// ---------------------------------------------------------------------------------------
// Crawl
// ---------------------------------------------------------------------------------------

/** The folder of a network URL or page URL, without the trailing slash. */
export function baseOf(url) {
  const u = new URL(url);
  const path = u.pathname.endsWith("/") ? u.pathname : u.pathname.replace(/[^/]*$/, "");
  return (u.origin + path).replace(/\/$/, "");
}

/** Describe the request exactly as it leaves the browser. */
export function requestText() {
  return `${CRAWL_REQUEST.action} ${JSON.stringify(CRAWL_REQUEST.args)}`;
}

function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => { onTimeout?.(); reject(Object.assign(new Error("timeout"), { timeout: true })); }, ms);
    }),
  ]);
}

/**
 * Crawl the network from the entry node, following trusted_peers breadth first.
 *
 * :param opts.entry: The start node's network URL (chooseStart() picks it).
 * :param opts.entryKnown: False when the start node is not in Compass's directory (a node the
 *   visitor typed in): it is marked unknownStart, so "contact every linked node" never covers it.
 *   By default, whether directory() knows its origin.
 * :param opts.transport: {list(base, args, signal) -> result of list_opportunities}.
 * :param opts.consent: async (info) -> true to contact the node. Called before any contact.
 * :param opts.directory: (origin) -> known node config {id, place, short, org} or null.
 * :param opts.onEvent: (event) -> void, for the maps and the receipt as nodes answer.
 * :param opts.maxHops, opts.timeoutMs.
 * :param opts.receipt: Array the requests are appended to, before each one leaves.
 * :return: {nodes, items, blocked, receipt}.
 */
export async function crawl({ entry, transport, consent, directory = () => null, onEvent = () => {},
  maxHops = MAX_HOPS, timeoutMs = NODE_TIMEOUT_MS, receipt = [], entryKnown = null }) {
  const nodes = [];
  const items = [];
  const blocked = [];
  const partners = [];
  const seen = new Set();
  const queue = [{ base: baseOf(entry), hop: 0, parent: null, link: null }];

  while (queue.length) {
    const job = queue.shift();
    const origin = new URL(job.base).origin;
    const key = job.base;
    if (seen.has(key)) continue; // cycle-safe: each node once per search
    seen.add(key);
    const known = directory(origin) || null;
    const node = {
      base: job.base, origin, hop: job.hop, parent: job.parent ? job.parent.base : null,
      path: [...(job.parent ? job.parent.path : []), known?.short || new URL(job.base).host],
      id: known?.id || null, place: known?.place || null,
      label: known?.short || job.link?.label || new URL(job.base).host,
      org: known?.org || "",
      linkLabel: job.link?.label || null,
      linkRelation: job.link?.relation || null,
      linkSource: job.link?.relation_source_url || null,
      unverifiedLink: job.hop > 0 && !job.link?.relation_source_url,
      unknownStart: job.hop === 0 && !(entryKnown ?? Boolean(known)),
      linkKind: job.link?.kind || null,
      kind: "lab", memberOf: null, membership: null, links: [], partnerCount: 0,
      state: "asking", total: 0, matching: 0, blockedCount: 0, reasons: [],
    };
    nodes.push(node);
    onEvent({ type: "node", node });

    const entryRow = {
      kind: "search", to: origin, to_label: node.label,
      via: job.parent ? job.parent.label : null,
      request: requestText(),
      also: "Reads its public agent-manifest.json and opens its action bridge page in a hidden frame.",
      consent: null, result: null,
    };
    receipt.push(entryRow);
    const ok = await consent({ node, request: requestText(), parent: job.parent });
    entryRow.consent = ok ? "allowed" : "declined";
    if (!ok) {
      node.state = node.unverifiedLink ? "blocked" : "skipped";
      if (node.unverifiedLink) node.reasons = ["you skipped it: the link to it has no public source"];
      entryRow.result = "Not contacted.";
      onEvent({ type: "node", node });
      continue;
    }

    let result;
    const controller = new AbortController();
    try {
      result = await withTimeout(Promise.resolve(transport.list(job.base, { ...CRAWL_REQUEST.args }, controller.signal)),
        timeoutMs, () => controller.abort());
    } catch (error) {
      node.state = "no-response";
      node.reasons = [error.timeout ? `no answer within ${Math.round(timeoutMs / 1000)} s` : "could not be read"];
      entryRow.result = error.timeout ? `No answer within ${Math.round(timeoutMs / 1000)} s.` : "Could not be read.";
      onEvent({ type: "node", node });
      continue;
    }

    const list = Array.isArray(result?.items) ? result.items : [];
    const passed = [];
    for (const raw of list.slice(0, 50)) {
      const { codes, warnings } = checkItem(raw, known?.officialDomains);
      if (codes.length) {
        blocked.push({
          id: typeof raw?.id === "string" ? raw.id.slice(0, 80) : "(no id)",
          title: typeof raw?.title === "string" ? raw.title.slice(0, 160) : "(no title)",
          node: node.label, origin, codes, reasons: codes.map((c) => LINT_REASONS[c]),
        });
      } else {
        passed.push({ raw, warnings });
      }
    }
    // Weak signals spread over several items add up: two different ones in one node count
    // like two in one item.
    const spread = new Set(passed.flatMap(({ raw }) => lintItem(raw).filter((c) => SCAM_CODES.includes(c))));
    // Not for nodes in Compass's own directory with official domains: there, two weak false
    // positives would hide a whole university, so each stays a warning on its call.
    if (spread.size >= 2 && !(known?.officialDomains || []).length) {
      for (const { raw } of passed.splice(0)) {
        blocked.push({ id: String(raw?.id ?? "(no id)").slice(0, 80), title: String(raw?.title ?? "(no title)").slice(0, 160),
          node: node.label, origin, codes: [...spread], reasons: [...spread].map((c) => LINT_REASONS[c]) });
      }
    }
    node.total = list.length;
    node.blockedCount = list.length - passed.length;
    node.reasons = [...new Set(blocked.filter((b) => b.origin === origin).flatMap((b) => b.reasons))];
    // One scam or injection item makes the whole node hostile: none of its items are shown and
    // its links are not followed. A fee or a missing source blocks only that item.
    const hostile = blocked.some((b) => b.origin === origin && b.codes.some((c) => SCAM_CODES.includes(c)));
    node.hostile = hostile;
    node.withheld = hostile ? passed.length : 0;
    if (hostile) {
      node.reasons.push(passed.length
        ? `${passed.length === 1 ? "its other item was" : `its other ${passed.length} items were`} withheld and its links not followed, because the node published scam or injection content`
        : "its links were not followed, because the node published scam or injection content");
      passed.length = 0;
    }
    node.state = hostile || (list.length && !passed.length) ? "blocked" : "live";
    const about = result?.node && typeof result.node === "object" ? result.node : {};
    node.kind = about.kind === "university" ? "university" : "lab";
    if (node.kind === "lab" && about.member_of && typeof about.member_of.url === "string") {
      try {
        node.memberOf = { base: baseOf(about.member_of.url), name: String(about.member_of.name || "").slice(0, 120) };
      } catch {
        node.memberOf = null;
      }
    }
    if (node.kind === "university" && node.state === "live") {
      for (const p of (Array.isArray(result?.partners) ? result.partners : []).slice(0, 40)) {
        const partner = cleanPartner(p, node);
        if (partner) { partners.push(partner); node.partnerCount += 1; }
      }
    }
    for (const { raw, warnings } of passed) {
      // Whose students an "own students" place is for: a university's own, or a lab's university.
      const uniBase = node.kind === "university" ? node.base : node.memberOf?.base || null;
      const uniLabel = node.kind === "university" ? (known?.org || node.label) : node.memberOf?.name || null;
      items.push({ item: raw, warnings, origin, nodeBase: job.base, node: node.label, path: node.path.slice(),
        uniOrigin: uniBase ? new URL(uniBase).origin : null, uniLabel });
    }
    // Count again here: a hostile node's clean items were withheld after the first count.
    node.blockedCount = list.length - passed.length;
    entryRow.result = `${list.length} item${list.length === 1 ? "" : "s"} received`
      + (node.blockedCount ? `, ${node.blockedCount} blocked or withheld (${node.reasons.join("; ")})` : "") + ".";
    onEvent({ type: "node", node });

    if (node.state === "blocked") continue; // never follow a blocked node's links
    const peers = Array.isArray(result?.trusted_peers) ? result.trusted_peers.slice(0, 10) : [];
    for (const peer of peers) {
      let base;
      try {
        base = baseOf(String(peer.page || peer.url));
        if (!/^https?:$/.test(new URL(base).protocol)) continue;
      } catch {
        continue;
      }
      const kind = ["member", "partner"].includes(peer.kind) ? peer.kind : "peer";
      // Only a university can vouch for its labs; a lab's "member" link can only point at its own university.
      if (kind === "member" && node.kind !== "university" && node.memberOf?.base !== base) continue;
      node.links.push({ base, kind });
      if (job.hop >= maxHops) continue; // links are recorded (for membership checks) but not followed
      queue.push({ base, hop: job.hop + 1, parent: node, link: {
        kind,
        label: typeof peer.label === "string" ? peer.label.slice(0, 120) : null,
        relation: typeof peer.relation === "string" ? cutQuote(peer.relation, 200) : null,
        relation_source_url: typeof peer.relation_source_url === "string" && /^https:\/\//.test(peer.relation_source_url)
          ? peer.relation_source_url : null,
      } });
    }
  }
  checkMembership(nodes);
  return { nodes, items, blocked, receipt, partners };
}

/**
 * A partner as a university node returned it (untrusted): keep plain fields, an https source
 * and real coordinates, or drop it.
 */
function cleanPartner(p, node) {
  if (!p || typeof p !== "object" || typeof p.name !== "string" || typeof p.source_url !== "string") return null;
  if (!/^https:\/\//.test(p.source_url)) return null;
  const text = `${p.name} ${p.city || ""}`;
  if (AI_DIRECTIVE.some((re) => re.test(text))) return null;
  const lat = Number(p.lat), lon = Number(p.lon);
  return {
    name: p.name.slice(0, 120), city: typeof p.city === "string" ? p.city.slice(0, 60) : "",
    country: typeof p.country === "string" ? p.country.slice(0, 2) : "",
    kind: ["erasmus", "double_degree", "alliance", "joint_programme", "bilateral"].includes(p.kind) ? p.kind : "bilateral",
    source_url: p.source_url, valid: typeof p.valid === "string" ? p.valid.slice(0, 40) : null,
    lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null, lon: Number.isFinite(lon) && Math.abs(lon) <= 180 ? lon : null,
    of: node.label, ofBase: node.base,
  };
}

/**
 * A lab may say which university it belongs to. It counts only if that university's node,
 * reached in this search, lists the lab back as one of its own.
 *
 * Sets node.membership: "verified" | "not-listed" (the university was asked and does not list
 * it) | "unchecked" (the university was not reached) | null (the lab names no university).
 */
export function checkMembership(nodes) {
  for (const node of nodes) {
    if (!node.memberOf) { node.membership = null; continue; }
    const uni = nodes.find((n) => n.base === node.memberOf.base && n.state === "live" && n.kind === "university");
    if (!uni) { node.membership = "unchecked"; continue; }
    node.membership = uni.links.some((l) => l.kind === "member" && l.base === node.base) ? "verified" : "not-listed";
    node.memberOfLabel = uni.label;
  }
}

// ---------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------

/** Warning shown on both rows when two nodes publish the same id with different sources. */
export const SAME_ID_WARNING = "Same id published by two nodes with different source pages: check which source is the real call";

/** Warning shown when two nodes copy the same call page but disagree on its deadline, rules or fee. */
export const DIFFERENT_COPY_WARNING = "Two nodes copied this call from the same page but disagree on its deadline, rules or fee: trust the source page";

/**
 * Build the table rows: matching items first (by deadline), then items seen on the way.
 *
 * Dedupe rule: rows are keyed by (origin, id), so a node reached first can never hide another
 * node's call by reusing its id. When two origins publish the same id with the same source_url,
 * it is one call listed twice (such as a lab repeating its university's grant): the first route
 * is kept, unless the copies disagree on deadline, eligibility, how to apply or fee: then both
 * rows are kept with DIFFERENT_COPY_WARNING, so a nearer node cannot quietly rewrite a call.
 * When the source_url differs, both rows are kept and both carry SAME_ID_WARNING.
 */
/** Days after which a copied call counts as stale: its page may have changed. */
export const STALE_DAYS = 30;

/**
 * How long ago the publishing node says it compared the call with its page (last_verified is
 * the node's claim; Compass does not check it).
 *
 * :return: {days, text, stale}, or null when the date is missing or unreadable.
 */
export function verifiedAge(lastVerified, today = localDate()) {
  if (typeof lastVerified !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(lastVerified)) return null;
  const days = Math.round((Date.parse(today) - Date.parse(lastVerified.slice(0, 10))) / 86400000);
  if (!Number.isFinite(days)) return null;
  // The date is the node's own claim, so the text says who made it.
  if (days < 0) return { days, stale: true, text: "The node gives a check date in the future" };
  const when = days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
  return { days, stale: days > STALE_DAYS, text: `The node says it checked this against the call's page ${when}` };
}

export function buildRows(found, profile, today = localDate()) {
  const topics = parseTopics(profile.topic);
  const seenKeys = new Set();
  const byId = new Map();
  const rows = [];
  for (const entry of found) {
    const id = `${entry.item.id}`;
    const key = `${entry.origin}\u0000${id}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const earlier = byId.get(id) || [];
    // Same call reached by another route: drop the copy only when its key facts agree.
    const facts = (it) => JSON.stringify([it.deadline ?? null, it.eligibility ?? null, it.how_to_apply ?? null, it.application_fee ?? null]);
    const twin = earlier.find((r) => r.item.source_url === entry.item.source_url);
    if (twin && facts(twin.item) === facts(entry.item)) continue;
    const mismatch = twin ? DIFFERENT_COPY_WARNING : SAME_ID_WARNING;
    const days = daysLeft(entry.item.deadline, today);
    const row = {
      ...entry,
      id,
      matches: matchesTopic(entry.item, topics),
      days,
      countdown: countdownText(days, entry.item.deadline === null),
      warnings: [...(entry.warnings || [])],
      assessment: assess(entry.item, profile, today, entry),
      verified: verifiedAge(entry.item.last_verified, today),
    };
    if (earlier.length) {
      for (const r of [...earlier, row]) if (!r.warnings.includes(mismatch)) r.warnings.push(mismatch);
    }
    byId.set(id, [...earlier, row]);
    rows.push(row);
  }
  // Open calls first, soonest deadline first; rolling calls after them; closed calls last.
  const rank = (r) => (r.days == null ? 1 : r.days < 0 ? 2 : 0);
  const byDeadline = (a, b) => rank(a) - rank(b) || (rank(a) === 2 ? (b.days - a.days) : (a.days ?? 0) - (b.days ?? 0))
    || String(a.item.title).localeCompare(String(b.item.title));
  return {
    matching: rows.filter((r) => r.matches).sort(byDeadline),
    seen: rows.filter((r) => !r.matches).sort(byDeadline),
  };
}

/**
 * The public fields of one found item, for the assistant and for other sites. No verdict,
 * no profile: only what the node published, plus where Compass found it.
 */
export function publicCall(entry, networkUrlOf = () => null) {
  const it = entry.item;
  const pick = ["id", "title", "description", "type", "host", "degree_awarded_by", "topics", "eligibility", "deadline",
    "deadline_display", "start", "duration_months", "documents", "how_to_apply", "application_fee", "research_exchanges", "source_url",
    "last_verified", "network"];
  const out = {};
  for (const k of pick) if (it[k] !== undefined) out[k] = JSON.parse(JSON.stringify(it[k]));
  out.published_by = { node: entry.node, network_url: networkUrlOf(entry) };
  out.reached_via = entry.path.join(" > ");
  return out;
}

/** Search public calls by topic, in code. */
export function searchCalls(calls, topic, limit = 10) {
  const topics = parseTopics(topic);
  const hits = calls.filter((c) => matchesTopic(c, topics));
  return { total_matches: hits.length, returned: Math.min(hits.length, limit), items: hits.slice(0, limit) };
}

// ---------------------------------------------------------------------------------------
// Receipt
// ---------------------------------------------------------------------------------------

/**
 * The receipt as a plain object, ready to download. It lists requests only, never the profile.
 */
export function receiptDocument(rows, now = new Date(), start = null) {
  return {
    title: "Opportunity Compass: what left your browser",
    generated_at: now.toISOString(),
    ...(start?.url ? { started_from: { url: start.url, name: start.name || null, in_compass_directory: Boolean(start.known) } } : {}),
    profile_sent: false,
    statement: "Your profile was not sent to anyone. Compass checks it in this browser.",
    requests: rows.map((r, i) => ({ n: i + 1, ...r })),
  };
}
