// One travelling map. The camera follows the request: it starts on the chosen start node, widens as
// each trusted node is asked, and ends framing the whole route, out to Hamilton or Guangzhou
// when the search goes that far. Places come from map/positions.json (percent of the Equal
// Earth world frame); the land is map/travel.svg, drawn in the same projection.

const SVG = "http://www.w3.org/2000/svg";
const FLY_MS = 1100;
const DRAW_MS = 900;

function el(name, attrs = {}, parent = null) {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (parent) parent.append(node);
  return node;
}

function html(tag, cls, text, parent) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  if (parent) parent.append(node);
  return node;
}

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const lerp = (a, b, t) => a + (b - a) * t;

function sentence(reasons) {
  const text = reasons.join("; ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** A gentle arc from a to b, as a quadratic curve: the bend grows with the distance. */
function arc(a, b) {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const bend = 0.18;
  return [a, [(a[0] + b[0]) / 2 + dy * bend, (a[1] + b[1]) / 2 - dx * bend], b];
}

/** The part of a quadratic curve from 0 to t (de Casteljau), as path data. */
function partial([p0, p1, p2], t) {
  const q0 = [lerp(p0[0], p1[0], t), lerp(p0[1], p1[1], t)];
  const q1 = [lerp(p1[0], p2[0], t), lerp(p1[1], p2[1], t)];
  const end = [lerp(q0[0], q1[0], t), lerp(q0[1], q1[1], t)];
  return `M${p0[0]} ${p0[1]} Q${q0[0]} ${q0[1]} ${end[0]} ${end[1]}`;
}

/** Equal Earth (Šavrič, Patterson, Jenny 2018), as d3-geo draws it; for places that arrive at search time. */
function equalEarth(lon, lat) {
  const A1 = 1.340264, A2 = -0.081106, A3 = 0.000893, A4 = 0.003796, M = Math.sqrt(3) / 2;
  const lambda = lon * Math.PI / 180, phi = lat * Math.PI / 180;
  const l = Math.asin(M * Math.sin(phi)), l2 = l * l, l6 = l2 * l2 * l2;
  return [lambda * Math.cos(l) / (M * (A1 + 3 * A2 * l2 + l6 * (7 * A3 + 9 * A4 * l2))), l * (A1 + A2 * l2 + l6 * (A3 + A4 * l2))];
}

const KIND_WORDS = { erasmus: "Erasmus agreement", double_degree: "double degree", alliance: "alliance", joint_programme: "joint programme", bilateral: "bilateral agreement" };

/**
 * The map and its camera.
 */
export class Maps {
  /**
   * :param root: {map, places}: the map frame and the hidden place list.
   * :param config: config.json.
   */
  constructor(root, config) {
    this.root = root;
    this.config = config;
    this.reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.drawn = new Map();
    this.overlays = [];
    this.anim = null;
  }

  async load() {
    const [positions, text] = await Promise.all([
      fetch("map/positions.json").then((r) => r.json()),
      fetch("map/travel.svg").then((r) => r.text()),
    ]);
    const source = new DOMParser().parseFromString(text, "image/svg+xml").documentElement;
    const vb = source.getAttribute("viewBox").split(/[\s,]+/).map(Number);
    this.W = vb[2];
    this.H = vb[3];
    this.places = Object.fromEntries(Object.entries(positions).filter(([k]) => !k.startsWith("_")));
    this.projection = positions._projection || null;
    const f = positions._europeFrameOnWorld;
    this.home = f ? this.boxOf([[f.left, f.top], [f.left + f.width, f.top + f.height]].map(([x, y]) => this.pt({ x, y })), 0.02)
      : { x: 0, y: 0, w: this.W, h: this.H };

    const frame = this.root.map;
    frame.replaceChildren();
    this.svg = el("svg", { viewBox: `0 0 ${this.W} ${this.H}`, preserveAspectRatio: "xMidYMid slice", "aria-hidden": "true",
      focusable: "false" }, frame);
    el("rect", { x: -this.W, y: -this.H, width: 3 * this.W, height: 3 * this.H, class: "sea" }, this.svg);
    for (const path of source.querySelectorAll("path")) {
      el("path", { d: path.getAttribute("d"), class: path.getAttribute("class") || "land" }, this.svg);
    }
    this.routes = el("g", { class: "routes" }, this.svg);
    this.dotsLayer = el("g", { class: "dots" }, this.svg);
    this.labels = html("div", "map-labels", null, frame);
    this.drawBase();

    this.view = { ...this.home };
    this.apply();
    if (typeof ResizeObserver === "function") new ResizeObserver(() => this.apply()).observe(frame);
  }

  /** Latitude and longitude → map units, or null without the stored projection. */
  project(lat, lon) {
    const p = this.projection;
    if (!p || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const [x, y] = equalEarth(lon, lat);
    return [(x * p.scale + p.translate[0]) * this.W / p.width, (p.translate[1] - y * p.scale) * this.H / p.height];
  }

  /** Percent of the world frame → map units. */
  pt(p) {
    return [p.x * this.W / 100, p.y * this.H / 100];
  }

  drawBase() {
    const list = this.root.places;
    list.replaceChildren();
    this.dots = {};
    for (const [id, place] of Object.entries(this.places)) {
      const live = place.state === "live";
      const inst = (place.institutions || []).join("; ");
      html("li", null, `${place.name}${live ? " (live node)" : " (project partner, not a node yet)"}${inst ? `: ${inst}` : ""}`, list)
        .dataset.place = id;
      if (!place.world) continue;
      const [cx, cy] = this.pt(place.world);
      const c = el("circle", { cx, cy, r: 1, class: live ? "dot live" : "dot partner", "data-place": id }, this.dotsLayer);
      c.dataset.px = live ? 6 : 4;
      el("title", {}, c).textContent = `${place.name}${inst ? `: ${inst}` : ""}`;
      this.dots[id] = c;
      if (!live && (this.config.europeLabels || []).includes(id)) {
        const label = html("div", "map-label minor", place.name.replace(/\s*\(.*\)$/, ""), this.labels);
        this.overlays.push({ el: label, at: [cx, cy], side: "right", minor: true });
      }
    }
    this.liveLabels = {};
    for (const node of this.config.nodes) {
      const place = node.place && this.places[node.place];
      if (!place?.world || node.kind === "university") continue; // a university shares its lab's city: its dot gets a ring
      const label = html("div", "map-label node", null, this.labels);
      html("strong", null, node.short, label);
      html("span", "org", node.org, label);
      html("span", "count", "Not asked yet", label);
      const o = { el: label, at: this.pt(place.world), side: node.labelSide || "right", dy: (node.labelDy || 0) * 2.5, node: node.id };
      this.overlays.push(o);
      this.liveLabels[node.id] = label;
    }
  }

  // ---------------- camera ----------------

  /** A box around points, padded, at least minW wide. */
  boxOf(points, pad = 0.22, minW = 60) {
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const w = Math.max(x1 - x0, minW), h = Math.max(y1 - y0, minW * 0.5);
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    return { x: cx - w * (0.5 + pad), y: cy - h * (0.5 + pad), w: w * (1 + 2 * pad), h: h * (1 + 2 * pad) };
  }

  /** Fit a box to the frame's shape, inside the world where it can be. */
  fitted(box) {
    const r = this.root.map.clientWidth / Math.max(this.root.map.clientHeight, 1) || 2;
    let { x, y, w, h } = box;
    if (w / h < r) { const nw = h * r; x -= (nw - w) / 2; w = nw; } else { const nh = w / r; y -= (nh - h) / 2; h = nh; }
    if (w > this.W) { x = (this.W - w) / 2; } else { x = Math.min(Math.max(x, 0), this.W - w); }
    if (h > this.H) { y = (this.H - h) / 2; } else { y = Math.min(Math.max(y, 0), this.H - h); }
    return { x, y, w, h };
  }

  /** Move the camera to a box, smoothly unless the visitor prefers reduced motion. */
  fly(box) {
    const to = this.fitted(box);
    const from = { ...this.view };
    cancelAnimationFrame(this.anim);
    if (this.reduced) {
      this.view = to;
      this.apply();
      return;
    }
    const start = performance.now();
    const step = (now) => {
      const t = Math.min((now - start) / FLY_MS, 1);
      const k = ease(t);
      this.view = { x: lerp(from.x, to.x, k), y: lerp(from.y, to.y, k), w: lerp(from.w, to.w, k), h: lerp(from.h, to.h, k) };
      this.apply();
      if (t < 1) this.anim = requestAnimationFrame(step);
    };
    this.anim = requestAnimationFrame(step);
  }

  /** Draw the current view: viewBox, sizes that stay the same on screen, label positions. */
  apply() {
    if (!this.svg) return;
    const frame = this.root.map;
    const v = this.fitted(this.view);
    this.view = v;
    this.svg.setAttribute("viewBox", `${v.x} ${v.y} ${v.w} ${v.h}`);
    const k = v.w / Math.max(frame.clientWidth, 1); // map units per screen pixel
    this.svg.style.setProperty("--k", k);
    for (const c of this.dotsLayer.querySelectorAll(".dot, .uni-ring")) c.setAttribute("r", Number(c.dataset.px) * k);
    for (const m of this.dotsLayer.querySelectorAll(".agreement")) {
      const size = Number(m.dataset.px) * 2 * k;
      m.setAttribute("x", m.at[0] - size / 2); m.setAttribute("y", m.at[1] - size / 2);
      m.setAttribute("width", size); m.setAttribute("height", size);
    }
    for (const m of this.routes.querySelectorAll(".marker")) this.drawMarker(m, k);
    frame.classList.toggle("zoomed-out", v.w > 420);
    frame.classList.toggle("zoomed-in", v.w < 260);
    const placed = [];
    const ordered = [...this.overlays].sort((a, b) => (b.priority || 0) - (a.priority || 0));
    for (const o of ordered) {
      const x = (o.at[0] - v.x) / v.w * 100;
      const y = (o.at[1] - v.y) / v.h * 100;
      const inside = x > -2 && x < 102 && y > -2 && y < 102;
      const px = [x * frame.clientWidth / 100, y * frame.clientHeight / 100];
      // Keep the busiest view readable: a label whose dot sits on another labelled dot is hidden.
      const crowded = !o.note && placed.some((p) => Math.hypot(p[0] - px[0], p[1] - px[1]) < (o.minor ? 90 : 44));
      const hide = !inside || crowded || (o.minor && v.w > 260) || o.el.dataset.off === "1";
      o.el.hidden = hide;
      if (hide) continue;
      if (!o.minor && !o.note) placed.push(px);
      o.el.style.left = `${x}%`;
      o.el.style.top = `calc(${y}% + ${o.dy || 0}px)`;
      o.el.classList.toggle("side-left", o.side === "left");
      o.el.classList.toggle("side-right", o.side !== "left");
    }
  }

  // ---------------- search ----------------

  /** Where a crawl node sits, in map units, or null. */
  position(node, nodes) {
    const known = this.config.nodes.find((n) => n.origins.includes(node.origin));
    const place = known?.place && this.places[known.place];
    if (place?.world) return this.pt(place.world);
    const parent = nodes.find((n) => n.base === node.parent);
    const pp = parent && this.position(parent, nodes);
    // A node with no address sits just off its referrer, in the sea when it can.
    return pp ? [pp[0] - 9, pp[1] - 7] : null;
  }

  /**
   * Clear the route and go back to the start node before a new search.
   *
   * :param entryUrl: The network URL the search starts from (the visitor's choice).
   */
  reset(entryUrl) {
    cancelAnimationFrame(this.anim);
    if (this.viewBar) this.viewBar.hidden = true;
    this.drawn.clear();
    this.routes.replaceChildren();
    this.overlays = this.overlays.filter((o) => { if (o.note) o.el.remove(); return !o.note; });
    for (const c of Object.values(this.dots)) c.classList.remove("reached", "dest", "asking");
    this.dotsLayer.querySelectorAll(".uni-ring").forEach((r) => r.remove());
    this.dotsLayer.querySelectorAll(".agreement").forEach((m) => m.remove());
    this.overlays = this.overlays.filter((o) => { if (o.agreement) o.el.remove(); return !o.agreement; });
    this.root.places.querySelectorAll("li.agreement").forEach((li) => li.remove());
    for (const [id, label] of Object.entries(this.liveLabels)) {
      label.classList.remove("has-match");
      label.querySelector(".count").textContent = "Not asked yet";
      label.querySelector(".uni-count")?.remove();
      const o = this.overlays.find((x) => x.node === id);
      if (o) o.priority = 0;
    }
    this.focusStart(entryUrl || this.config.entry, false, true);
  }

  /**
   * Point the camera at the node the search starts from. A node with no place on the map (one
   * the visitor typed in) gets the default view.
   *
   * :param entryUrl: The start node's network URL.
   * :param instant: Jump without flying (first view of the page).
   * :param close: Zoom to the start node itself, as a search begins.
   */
  focusStart(entryUrl, instant = false, close = false) {
    if (!this.svg) return;
    let origin = null;
    try {
      origin = new URL(entryUrl).origin;
    } catch {
      origin = null;
    }
    const node = origin && this.config.nodes.find((n) => n.origins.includes(origin));
    const place = node?.place && this.places[node.place];
    // Before a search the page shows the whole of Europe, where the live nodes are; a start
    // outside that frame gets its own view. During a search reset() zooms to the start itself.
    const at = place?.world ? this.pt(place.world) : null;
    const h = this.home;
    const inHome = at && at[0] >= h.x && at[0] <= h.x + h.w && at[1] >= h.y && at[1] <= h.y + h.h;
    const box = !at ? this.home : close || !inHome ? this.boxOf([at], 0.2, 70) : this.home;
    if (instant) {
      cancelAnimationFrame(this.anim);
      this.view = this.fitted(box);
      this.apply();
    } else {
      this.fly(box);
    }
  }

  /**
   * Show one node's state as the crawl goes, and move the camera to keep the route in view.
   *
   * :param node: A crawl node; parent is the referrer's base.
   * :param nodes: Every crawl node so far.
   */
  update(node, nodes) {
    const known = this.config.nodes.find((n) => n.origins.includes(node.origin));
    const dot = known?.place ? this.dots[known.place] : null;
    if (dot) dot.classList.toggle("asking", node.state === "asking");
    const p = this.position(node, nodes);
    const parent = nodes.find((n) => n.base === node.parent) || null;
    const pp = parent ? this.position(parent, nodes) : null;

    // The camera frames every node asked so far, so the next stop flies into view.
    const pts = nodes.map((n) => this.position(n, nodes)).filter(Boolean);
    if (pts.length) this.fly(this.boxOf(pts, nodes.length === 1 ? 0.2 : 0.18, 70));

    const label = known && this.liveLabels[known.id];
    if (label) {
      const count = label.querySelector(".count");
      count.textContent = { asking: "Asking…", live: `${node.total} call${node.total === 1 ? "" : "s"}, counting…`,
        "no-response": "Didn't respond", skipped: "Skipped by you", blocked: "Blocked" }[node.state] || count.textContent;
      const o = this.overlays.find((x) => x.node === known.id);
      if (o) o.priority = 10 + node.hop;
    }
    if (node.state === "asking" || !p || this.drawn.has(node.base)) {
      this.apply();
      return;
    }
    this.drawn.set(node.base, true);
    if (dot && node.state === "live") dot.classList.add("reached");
    if (p && node.state === "live" && node.kind === "university" && !this.dotsLayer.querySelector(`.uni-ring[data-base="${CSS.escape(node.base)}"]`)) {
      // A university shares its lab's city: a ring around the dot, not a second dot.
      const ring = el("circle", { cx: p[0], cy: p[1], r: 1, class: "uni-ring", "data-base": node.base });
      ring.dataset.px = 11;
      el("title", {}, ring).textContent = `${node.org || node.label}: university node`;
      this.dotsLayer.prepend(ring);
    }
    if (pp) {
      const curve = arc(pp, p);
      const cls = node.state === "live" ? "seg ok" : node.state === "blocked" ? "seg blocked" : "seg silent";
      const seg = el("path", { d: partial(curve, this.reduced ? 1 : 0), class: cls, "data-to": node.base }, this.routes);
      seg.curve = curve;
      this.routes.prepend(seg);
      if (!this.reduced) {
        const start = performance.now();
        const grow = (now) => {
          const t = Math.min((now - start) / DRAW_MS, 1);
          seg.setAttribute("d", partial(curve, ease(t)));
          if (t < 1) requestAnimationFrame(grow);
        };
        requestAnimationFrame(grow);
      }
    }
    if (node.state === "blocked" || node.state === "no-response" || node.state === "skipped") {
      const g = el("g", { class: `marker ${node.state}` }, this.routes);
      g.at = p;
      this.drawMarker(g, this.view.w / Math.max(this.root.map.clientWidth, 1));
      const note = html("div", node.state === "blocked" ? "blocked-note" : "node-note", null, this.labels);
      html("strong", null, node.state === "blocked" ? `Blocked: ${node.label}` : `${node.label}: ${node.state === "skipped" ? "skipped" : "didn't respond"}`, note);
      if (node.reasons.length) html("span", "reasons", ` ${sentence(node.reasons)}`, note);
      this.overlays.push({ el: note, at: p, side: pp && pp[0] < p[0] ? "right" : "left", note: true, priority: 30 });
    }
    this.apply();
  }

  drawMarker(g, k) {
    const [x, y] = g.at;
    const s = 7 * k;
    g.replaceChildren();
    if (g.classList.contains("blocked")) {
      el("path", { d: `M${x - s} ${y - s} l${2 * s} ${2 * s} M${x + s} ${y - s} l${-2 * s} ${2 * s}`, class: "x" }, g);
    } else {
      el("circle", { cx: x, cy: y, r: s * 0.8, class: "ring" }, g);
    }
  }

  /**
   * After the search: say per node how many calls match, light the route to the stops with
   * matches, and frame the whole route.
   */
  /**
   * Official partners a university node listed: small squares, labelled when zoomed in.
   * Partners already on the map as a node or a project partner are not drawn twice.
   */
  drawAgreements(partners) {
    const taken = Object.values(this.dots).map((c) => [Number(c.getAttribute("cx")), Number(c.getAttribute("cy"))]);
    for (const p of partners) {
      const at = this.project(p.lat, p.lon);
      if (!at) continue;
      if (taken.some(([x, y]) => Math.hypot(x - at[0], y - at[1]) < 1.2)) continue;
      taken.push(at);
      const m = el("rect", { class: "agreement", x: at[0], y: at[1], width: 1, height: 1 }, this.dotsLayer);
      m.dataset.px = 3.5;
      m.at = at;
      el("title", {}, m).textContent = `${p.name}: ${KIND_WORDS[p.kind] || "agreement"} with ${p.of}`;
      const label = html("div", "map-label minor agreement", (p.city || p.name).replace(/\s*\(.*\)$/, ""), this.labels);
      this.overlays.push({ el: label, at, side: "right", minor: true, agreement: true });
      html("li", "agreement", `${p.name}${p.city ? `, ${p.city}` : ""}: official partner of ${p.of} (${KIND_WORDS[p.kind] || "agreement"}), no node yet`, this.root.places);
    }
  }

  finish(nodes, matchCount, partners = []) {
    this.dotsLayer.querySelectorAll(".agreement").forEach((m) => m.remove());
    this.overlays = this.overlays.filter((o) => { if (o.agreement) o.el.remove(); return !o.agreement; });
    this.root.places.querySelectorAll("li.agreement").forEach((li) => li.remove());
    this.drawAgreements(partners);
    for (const node of nodes) {
      const known = this.config.nodes.find((n) => n.origins.includes(node.origin));
      const label = known && this.liveLabels[known.id];
      const matches = matchCount(node.base);
      if (label && node.state === "live") {
        label.querySelector(".count").textContent = matches
          ? `${matches} call${matches === 1 ? "" : "s"} match${matches === 1 ? "es" : ""}`
          : `${node.total} call${node.total === 1 ? "" : "s"}, none on your topic`;
        label.classList.toggle("has-match", matches > 0);
        label.querySelector(".count").classList.toggle("match", matches > 0);
        const o = this.overlays.find((x) => x.node === known.id);
        if (o) o.priority = (matches ? 40 : 10) + node.hop;
      }
      // A university shares its city's label with its lab: add its own line there.
      if (node.kind === "university" && node.state === "live" && known?.place) {
        const lab = this.config.nodes.find((n) => n.place === known.place && n.kind !== "university");
        const host = lab && this.liveLabels[lab.id];
        if (host) {
          const line = host.querySelector(".uni-count") || html("span", "count uni-count", null, host);
          line.classList.toggle("match", matches > 0);
          line.textContent = matches ? `${node.label}: ${matches} call${matches === 1 ? "" : "s"} match${matches === 1 ? "es" : ""}` : `${node.label}: ${node.total} call${node.total === 1 ? "" : "s"}, none on topic`;
          host.classList.toggle("has-match", host.classList.contains("has-match") || matches > 0);
          const o = this.overlays.find((x) => x.node === lab.id);
          if (o && matches) o.priority = Math.max(o.priority || 0, 40);
        }
      }
      if (matches > 0 && node.state === "live") {
        let walk = node;
        while (walk) {
          this.routes.querySelector(`.seg[data-to="${CSS.escape(walk.base)}"]`)?.classList.add("route");
          walk = nodes.find((n) => n.base === walk.parent) || null;
        }
        if (known?.place) this.dots[known.place]?.classList.add("dest");
      }
    }
    this.routes.querySelectorAll(".seg.halo").forEach((h) => h.remove());
    this.routes.querySelectorAll(".seg.route").forEach((s) => {
      const halo = el("path", { d: partial(s.curve, 1), class: "seg halo" });
      this.routes.prepend(halo);
    });
    // End on the answer: the stops on the route to the matching calls. With no match, the
    // whole route. Two buttons let the visitor switch between the two views.
    const all = nodes.map((n) => this.position(n, nodes)).filter(Boolean);
    const onRoute = new Set();
    for (const node of nodes) {
      if (!(node.state === "live" && matchCount(node.base) > 0)) continue;
      for (let walk = node; walk; walk = nodes.find((n) => n.base === walk.parent) || null) onRoute.add(walk);
    }
    const route = [...onRoute].map((n) => this.position(n, nodes)).filter(Boolean);
    this.views = { route: route.length ? this.boxOf(route, 0.2, 70) : null, all: all.length ? this.boxOf(all, 0.16, 70) : null };
    if (!this.views.route && !this.views.all) {
      // No stop has a place on the map (a start node the visitor typed in, skipped): keep the default view.
      if (this.viewBar) this.viewBar.hidden = true;
      this.fly(this.home);
      return;
    }
    this.showViewButtons();
    this.fly(this.views.route || this.views.all);
  }

  showViewButtons() {
    if (!this.viewBar) {
      this.viewBar = html("div", "map-views", null, this.root.map);
      this.viewBar.setAttribute("role", "group");
      this.viewBar.setAttribute("aria-label", "Map view");
      for (const [key, text] of [["route", "Your route"], ["all", "Whole search"]]) {
        const b = html("button", null, text, this.viewBar);
        b.type = "button";
        b.dataset.view = key;
        b.addEventListener("click", () => {
          if (!this.views?.[key]) return;
          this.fly(this.views[key]);
          this.markView(key);
        });
      }
    }
    this.viewBar.hidden = false;
    const routeBtn = this.viewBar.querySelector('[data-view="route"]');
    routeBtn.hidden = !this.views.route;
    this.markView(this.views.route ? "route" : "all");
  }

  markView(key) {
    for (const b of this.viewBar.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.view === key));
  }
}
