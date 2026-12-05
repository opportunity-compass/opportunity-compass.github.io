// Turns "Italy, Netherlands" into ISO country codes, in this browser.

const ALIASES = {
  uk: "GB", "united kingdom": "GB", britain: "GB", "great britain": "GB", england: "GB", scotland: "GB",
  wales: "GB", "northern ireland": "GB", holland: "NL", "the netherlands": "NL", usa: "US", us: "US",
  "united states": "US", america: "US", "czech republic": "CZ", russia: "RU", "south korea": "KR",
  korea: "KR", turkey: "TR", turkiye: "TR", "ivory coast": "CI", vietnam: "VN", iran: "IR", uae: "AE",
};

let table = null;

function normalise(text) {
  return String(text).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

function names() {
  if (table) return table;
  table = new Map(Object.entries(ALIASES));
  let display = null;
  try {
    display = new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    display = null;
  }
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const a of letters) {
    for (const b of letters) {
      const code = a + b;
      let name = null;
      try {
        name = display ? display.of(code) : null;
      } catch {
        name = null;
      }
      if (name && name !== code) table.set(normalise(name), code);
    }
  }
  return table;
}

/**
 * Parse a list of countries.
 *
 * :param text: Free text, such as "Italy, Netherlands" or "IT; NL".
 * :return: {codes: string[]|null (null when empty), unknown: string[]}.
 */
export function parseCountries(text) {
  const parts = String(text ?? "").split(/,|;|\/|\band\b|\n/i).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return { codes: null, unknown: [] };
  const codes = [];
  const unknown = [];
  const map = names();
  for (const part of parts) {
    const key = normalise(part);
    let code = map.get(key) || map.get(key.replace(/^the /, ""));
    if (!code && /^[a-z]{2}$/.test(key) && [...map.values()].includes(key.toUpperCase())) code = key.toUpperCase();
    if (code) {
      if (!codes.includes(code)) codes.push(code);
    } else {
      unknown.push(part.slice(0, 40));
    }
  }
  return { codes, unknown };
}
