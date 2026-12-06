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

const COUNTRY = { hamilton: "NZ", guangzhou: "China" }; // for the edge markers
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
    this.badges = [];
    this.mode = null; // "route", "all" or null: which finished view is shown
    this.target = null; // the box the camera was last asked to frame, refitted on resize
    this.crawlNodes = []; // the nodes of the current search, as crawl() reports them
    this.routeNodes = []; // the numbered route, start to the farthest stop with matching calls
    this.onSelect = null; // (selection) -> void: a dot was clicked
    this.legendTouched = false; // the visitor opened or folded the legend themselves
    this.edges = []; // edge markers for route stops outside the frame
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
    const world = el("g", { id: "travel-world" }, this.svg);
    for (const path of source.querySelectorAll("path")) {
      el("path", { d: path.getAttribute("d"), class: path.getAttribute("class") || "land" }, world);
    }
    this.routes = el("g", { class: "routes" }, this.svg);
    this.dotsLayer = el("g", { class: "dots" }, this.svg);
    this.selLayer = el("g", { class: "selection" }, this.svg);
    this.labels = html("div", "map-labels", null, frame);
    // Under the map: the route as chips, and the two view buttons (kept off the map so they
    // never hide a label, and below it on a phone).
    // The stage holds the frame, the zoom buttons, the legend and the node panel; the route
    // chips go under it.
    const stage = frame.closest(".map-stage") || frame;
    stage.parentElement?.querySelector(":scope > .map-under")?.remove();
    this.under = html("div", "map-under");
    this.under.hidden = true;
    stage.after(this.under);
    this.drawBase();

    this.view = { ...this.home };
    this.target = { ...this.home };
    this.apply();
    // The frame changes size with the page layout (side by side with the form on a wide
    // screen, full width on a phone): frame the same place again rather than drifting.
    if (typeof ResizeObserver === "function") {
      let last = [frame.clientWidth, frame.clientHeight];
      new ResizeObserver(() => {
        const now = [frame.clientWidth, frame.clientHeight];
        if (now[0] === last[0] && now[1] === last[1]) return;
        last = now;
        if (!this.flying && this.target) this.view = this.fitted(this.target);
        this.apply();
      }).observe(frame);
    }
    this.bindControls();
  }

  // ---------------- the visitor moves the map ----------------

  /** Zoom buttons, recentre, drag to pan, arrow keys, and a click on a dot. */
  bindControls() {
    const frame = this.root.map;
    const stage = frame.closest(".map-stage") || frame.parentElement;
    stage?.querySelector("#map-zoom-in")?.addEventListener("click", () => this.zoomBy(0.6));
    stage?.querySelector("#map-zoom-out")?.addEventListener("click", () => this.zoomBy(1 / 0.6));
    stage?.querySelector("#map-recentre")?.addEventListener("click", () => this.recentre());
    // The legend: open before a search, folded once it finishes, unless the visitor chose.
    this.legend = stage?.querySelector(".legend-box") || null;
    if (this.legend) {
      this.legend.querySelector("summary")?.addEventListener("click", () => { this.legendTouched = true; });
      this.legend.addEventListener("toggle", () => { if (!this.flying) this.apply(); });
    }
    // On a phone the node panel is a bottom sheet: close it once the map has mostly scrolled
    // out of view, so it never sits over the results.
    const panel = stage?.querySelector("#node-panel");
    if (panel && stage && typeof IntersectionObserver === "function") {
      new IntersectionObserver((entries) => {
        const e = entries[entries.length - 1];
        if (e.intersectionRatio >= 0.5 || panel.hidden || getComputedStyle(panel).position !== "fixed") return;
        const close = panel.querySelector("#node-panel-close");
        if (close) close.click(); else panel.hidden = true;
      }, { threshold: [0, 0.25, 0.5, 0.75, 1] }).observe(stage);
    }
    frame.addEventListener("keydown", (e) => {
      if (e.target !== frame || e.altKey || e.ctrlKey || e.metaKey) return;
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (step) {
        e.preventDefault();
        this.panBy(step[0] * this.view.w * 0.12, step[1] * this.view.h * 0.12);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        this.zoomBy(0.6);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        this.zoomBy(1 / 0.6);
      } else if (e.key === "0") {
        e.preventDefault();
        this.recentre();
      }
    });
    let drag = null;
    frame.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest?.("button, a")) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    });
    frame.addEventListener("pointermove", (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      if (!drag.moved) {
        drag.moved = true;
        try { frame.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
        frame.classList.add("dragging");
      }
      const k = this.view.w / Math.max(frame.clientWidth, 1);
      this.panBy(-dx * k, -dy * k, true);
      drag.x = e.clientX;
      drag.y = e.clientY;
    });
    const end = (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const click = !drag.moved && e.type === "pointerup";
      drag = null;
      frame.classList.remove("dragging");
      if (click) this.pick(e.clientX, e.clientY);
    };
    frame.addEventListener("pointerup", end);
    frame.addEventListener("pointercancel", end);
  }

  /** Move the camera by map units, now. */
  panBy(dx, dy, instant = false) {
    cancelAnimationFrame(this.anim);
    this.flying = false;
    const box = { ...this.view, x: this.view.x + dx, y: this.view.y + dy };
    if (instant || this.reduced) {
      this.target = box;
      this.view = this.fitted(box);
      this.apply();
    } else {
      this.fly(box);
    }
  }

  /** Zoom around the centre of the view: factor < 1 zooms in. */
  zoomBy(factor) {
    const v = this.view;
    const w = Math.min(Math.max(v.w * factor, 24), this.W);
    const h = w * v.h / v.w;
    this.fly({ x: v.x + v.w / 2 - w / 2, y: v.y + v.h / 2 - h / 2, w, h });
  }

  /** Back to what the map is for now: the finished view, else Europe (or the start outside it). */
  recentre() {
    const box = (this.mode && this.views?.[this.mode]) || this.views?.all || this.startBox || this.home;
    this.fly(box);
    this.announce(this.views ? "Map recentred on your search" : "Map recentred on Europe");
  }

  /**
   * What sits under a click: the search's nodes there, the directory's nodes there that were
   * not asked, a project partner place, or an official partner square. Calls onSelect.
   */
  pick(clientX, clientY) {
    if (!this.onSelect || !this.svg) return;
    const frame = this.root.map;
    const r = frame.getBoundingClientRect();
    const v = this.view;
    const k = v.w / Math.max(r.width, 1);
    const at = [v.x + (clientX - r.left) * k, v.y + (clientY - r.top) * k];
    const near = (p, px = 16) => p && Math.hypot(p[0] - at[0], p[1] - at[1]) <= px * k;
    let best = null;
    const consider = (p, sel) => {
      if (!near(p)) return;
      const d = Math.hypot(p[0] - at[0], p[1] - at[1]);
      if (!best || d < best.d - 0.01) best = { d, at: p, sel };
    };
    for (const n of this.crawlNodes) consider(this.position(n, this.crawlNodes), { kind: "spot" });
    for (const [id, place] of Object.entries(this.places)) if (place.world) consider(this.pt(place.world), { kind: "spot", place: id });
    for (const m of this.dotsLayer.querySelectorAll(".agreement")) consider(m.at, { kind: "agreement", partner: m.partner });
    if (!best) {
      this.onSelect(null);
      return;
    }
    if (best.sel.kind === "agreement") {
      this.onSelect({ kind: "agreement", at: best.at, partner: best.sel.partner });
      return;
    }
    // Everything at that spot: a university and its lab share a city.
    const same = (p) => p && Math.hypot(p[0] - best.at[0], p[1] - best.at[1]) < 0.5;
    const crawl = this.crawlNodes.filter((n) => same(this.position(n, this.crawlNodes)));
    const placeId = Object.keys(this.places).find((id) => this.places[id].world && same(this.pt(this.places[id].world))) || null;
    const asked = new Set(crawl.map((n) => n.origin));
    const directory = this.config.nodes.filter((n) => n.place && n.place === placeId && !n.test && !n.origins.some((o) => asked.has(o)));
    this.onSelect({ kind: "spot", at: best.at, crawl, directory, place: placeId });
  }

  /**
   * Mark a selection on the map: a ring at each spot and, for a search node, the links the
   * request took to reach it. Flies there when asked to.
   *
   * :param sel: {at, bases} or null to clear. bases: crawl node bases whose path to light.
   */
  highlight(sel, fly = false) {
    this.selLayer.replaceChildren();
    this.routes.querySelectorAll(".seg.hl").forEach((s) => s.classList.remove("hl"));
    this.root.map.classList.toggle("has-selection", Boolean(sel));
    if (!sel) return;
    const pts = [];
    for (const base of sel.bases || []) {
      for (let walk = this.crawlNodes.find((n) => n.base === base), guard = 0; walk && guard < 20; guard += 1) {
        this.routes.querySelectorAll(`.seg[data-to="${CSS.escape(walk.base)}"]:not(.halo)`).forEach((s) => s.classList.add("hl"));
        const p = this.position(walk, this.crawlNodes);
        if (p) pts.push(p);
        walk = this.crawlNodes.find((n) => n.base === walk.parent) || null;
      }
    }
    const at = sel.at || pts[0] || null;
    if (at) {
      const ring = el("circle", { cx: at[0], cy: at[1], r: 1, class: "sel-ring" }, this.selLayer);
      ring.dataset.px = 13;
      if (!pts.length) pts.push(at);
    }
    if (fly && pts.length) this.fly(this.boxOf(pts, 0.25, 50));
    this.apply();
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
  fitted(box, ratio = null) {
    const r = ratio || this.root.map.clientWidth / Math.max(this.root.map.clientHeight, 1) || 2;
    let { x, y, w, h } = box;
    if (w / h < r) { const nw = h * r; x -= (nw - w) / 2; w = nw; } else { const nh = w / r; y -= (nh - h) / 2; h = nh; }
    if (w > this.W) { x = (this.W - w) / 2; } else { x = Math.min(Math.max(x, 0), this.W - w); }
    if (h > this.H) { y = (this.H - h) / 2; } else { y = Math.min(Math.max(y, 0), this.H - h); }
    return { x, y, w, h };
  }

  /** Move the camera to a box, smoothly unless the visitor prefers reduced motion. */
  fly(box) {
    this.target = box;
    const to = this.fitted(box);
    const from = { ...this.view };
    cancelAnimationFrame(this.anim);
    if (this.reduced) {
      this.flying = false;
      this.view = to;
      this.apply();
      return;
    }
    this.flying = true;
    const start = performance.now();
    const step = (now) => {
      const t = Math.min((now - start) / FLY_MS, 1);
      const k = ease(t);
      this.view = { x: lerp(from.x, to.x, k), y: lerp(from.y, to.y, k), w: lerp(from.w, to.w, k), h: lerp(from.h, to.h, k) };
      if (t >= 1) {
        this.flying = false;
        this.view = this.fitted(box); // the frame may have changed size during the flight
      }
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
    for (const c of this.svg.querySelectorAll(".dot, .uni-ring, .sel-ring, .ping")) c.setAttribute("r", Number(c.dataset.px) * k);
    for (const m of this.dotsLayer.querySelectorAll(".agreement")) {
      const size = Number(m.dataset.px) * 2 * k;
      m.setAttribute("x", m.at[0] - size / 2); m.setAttribute("y", m.at[1] - size / 2);
      m.setAttribute("width", size); m.setAttribute("height", size);
    }
    for (const m of this.routes.querySelectorAll(".marker")) this.drawMarker(m, k);
    frame.classList.toggle("zoomed-out", v.w > 420);
    frame.classList.toggle("zoomed-in", v.w < 260);
    const FW = frame.clientWidth, FH = frame.clientHeight;
    const toPx = (at) => [(at[0] - v.x) / v.w * FW, (at[1] - v.y) / v.h * FH];
    const badgeAt = this.placeBadges(toPx, FW, FH);
    const placed = [];
    const shown = [];
    const ordered = [...this.overlays].sort((a, b) => (b.priority || 0) - (a.priority || 0));
    for (const o of ordered) {
      const b = o.node && badgeAt.get(o.node);
      const px = b ? b.px : toPx(o.at);
      const inside = px[0] > -0.02 * FW && px[0] < 1.02 * FW && px[1] > -0.02 * FH && px[1] < 1.02 * FH;
      // Keep the busiest view readable: a label whose dot sits on another labelled dot is hidden.
      const crowded = !o.note && placed.some((p) => Math.hypot(p[0] - px[0], p[1] - px[1]) < (o.minor ? 90 : 44));
      const offRoute = o.note && this.mode === "route";
      const hide = !inside || crowded || offRoute || (o.minor && v.w > 260) || o.el.dataset.off === "1";
      o.el.hidden = hide;
      if (hide) continue;
      if (!o.minor && !o.note) placed.push(px);
      o.el.classList.add("placed");
      shown.push({ o, px, gap: b ? b.w / 2 + 5 : o.minor ? 7 : o.note ? 12 : 10 });
    }
    // Place the labels: on the side asked for when the label fits there, else the other side,
    // else above or below; always inside the frame, and never on a stop badge, on the legend or
    // the zoom buttons, or on another label. A label that still cannot fit is shortened (its
    // organisation line goes, then it narrows) and the pass runs again.
    const M = 4;
    const fr = frame.getBoundingClientRect();
    const blockers = [];
    const stage = frame.closest(".map-stage");
    for (const box of [this.legend, stage?.querySelector(".map-controls"), stage?.querySelector("#node-panel")]) {
      if (!box || box.hidden || getComputedStyle(box).position !== "absolute") continue;
      const r = box.getBoundingClientRect();
      if (r.width) blockers.push({ l: r.left - fr.left - 4, t: r.top - fr.top - 4, r: r.right - fr.left + 4, b: r.bottom - fr.top + 4 });
    }
    blockers.push(...this.applyEdges(FW, FH, blockers)); // edge markers are placed first; labels keep clear of them
    const badges = [...badgeAt.values()].map((b) => ({ l: b.px[0] - b.w / 2 - 2, t: b.px[1] - 13, r: b.px[0] + b.w / 2 + 2, b: b.px[1] + 13 }));
    const area = (a, list) => list.reduce((sum, o) => sum + Math.max(0, Math.min(a.r, o.r) - Math.max(a.l, o.l)) * Math.max(0, Math.min(a.b, o.b) - Math.max(a.t, o.t)), 0);
    const level = new Map(); // label → how far it has been shortened (0, 1, 2)
    let results = [];
    for (let pass = 0; pass < 4; pass++) {
      for (const { o } of shown) {
        const n = level.get(o) || 0;
        o.el.classList.toggle("compact", n >= 1);
        o.el.classList.toggle("compact2", n >= 2);
      }
      const sizes = shown.map((s) => [s.o.el.offsetWidth, s.o.el.offsetHeight]);
      const taken = [];
      const clashed = [];
      results = shown.map(({ o, px, gap }, i) => {
        const [w, h] = sizes[i];
        const first = o.side === "left" ? "left" : "right";
        const other = first === "left" ? "right" : "left";
        const sx = { left: px[0] - gap - w, right: px[0] + gap };
        const mid = px[1] + (o.dy || 0) - h / 2;
        // Candidates, with a cost for moving away from the preferred spot: beside the dot (its own
        // side first, sliding up or down), then centred above or below it, sliding sideways.
        const cands = [];
        for (let d = 0; d <= 150; d += 10) {
          for (const side of [first, other]) {
            for (const y of d ? [mid + d, mid - d] : [mid]) cands.push({ side, x: sx[side], y, cost: (side === first ? 0 : 15) + (d ? 20 + d : 0), strict: true });
          }
          for (const dx of d ? [0, d, -d] : [0]) {
            cands.push({ side: first, x: px[0] - w / 2 + dx, y: px[1] + gap + d, cost: 30 + d + Math.abs(dx) / 2 });
            cands.push({ side: first, x: px[0] - w / 2 + dx, y: px[1] - gap - h - d, cost: 30 + d + Math.abs(dx) / 2 });
          }
        }
        let best = null;
        for (const c of cands) {
          // A label beside its dot must fit on that side; a centred one may slide sideways.
          const fits = !c.strict || (c.x >= M && c.x + w <= FW - M);
          const l = w > FW - 2 * M ? M : Math.min(Math.max(c.x, M), FW - M - w);
          const t = h > FH - 2 * M ? M : Math.min(Math.max(c.y, M), FH - M - h);
          const rect = { l, t, r: l + w, b: t + h };
          const clash = area(rect, taken) + area(rect, blockers);
          const score = (fits ? 0 : 1e6) + 4 * area(rect, badges) + 40 * clash + c.cost;
          if (!best || score < best.score) best = { score, rect, side: c.side, clash };
          if (score === 0) break;
        }
        if (best.clash > 0) clashed.push(o);
        taken.push(best.rect);
        return best;
      });
      // Shorten the labels that still overlap, the latest-placed (least important) first.
      const grow = clashed.filter((o) => (level.get(o) || 0) < 2);
      if (!grow.length) break;
      for (const o of grow) level.set(o, (level.get(o) || 0) + 1);
    }
    shown.forEach(({ o }, i) => {
      const best = results[i];
      o.el.style.left = `${best.rect.l}px`;
      o.el.style.top = `${best.rect.t}px`;
      o.el.classList.toggle("side-left", best.side === "left");
      o.el.classList.toggle("side-right", best.side !== "left");
    });
  }

  /**
   * Put the route's stop badges on their dots. Stops in the same city share one badge; badges
   * that would overlap on screen are pushed apart. Returns node id → {px, w} for the labels.
   */
  placeBadges(toPx, FW, FH) {
    const out = new Map();
    const boxes = [];
    for (const b of this.badges) {
      let [x, y] = toPx(b.at);
      const inside = x > -10 && x < FW + 10 && y > -10 && y < FH + 10;
      b.el.hidden = !inside;
      if (!inside) continue;
      const w = b.el.offsetWidth || 22, h = b.el.offsetHeight || 22;
      const [x0, y0] = [x, y];
      for (let i = 0; i < 40; i++) {
        const hit = boxes.find((o) => Math.abs(o.x - x) < (o.w + w) / 2 + 2 && Math.abs(o.y - y) < (o.h + h) / 2 + 2);
        if (!hit) break;
        let dx = x0 - hit.x, dy = y0 - hit.y;
        const d = Math.hypot(dx, dy);
        if (d < 0.5) { dx = 0; dy = -1; } else { dx /= d; dy /= d; }
        x += dx * 3;
        y += dy * 3;
      }
      x = Math.min(Math.max(x, w / 2 + 2), FW - w / 2 - 2);
      y = Math.min(Math.max(y, h / 2 + 2), FH - h / 2 - 2);
      boxes.push({ x, y, w, h });
      b.el.style.left = `${x}px`;
      b.el.style.top = `${y}px`;
      b.el.classList.toggle("moved", Math.hypot(x - x0, y - y0) > 3);
      for (const id of b.nodes) out.set(id, { px: [x, y], w });
    }
    return out;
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
    this.flying = false;
    if (this.viewBar) this.viewBar.hidden = true;
    this.clearStops();
    if (this.legend && !this.legendTouched) this.legend.open = true;
    this.setMode(null);
    this.updateUnder();
    this.drawn.clear();
    this.routes.replaceChildren();
    this.selLayer?.replaceChildren();
    this.root.map.classList.remove("has-selection");
    this.crawlNodes = [];
    this.routeNodes = [];
    this.views = null;
    for (const c of Object.values(this.dots)) if (c.classList.contains("live")) c.dataset.px = 6;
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
    if (!close) this.startBox = box;
    if (instant) {
      cancelAnimationFrame(this.anim);
      this.flying = false;
      this.target = box;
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
    this.crawlNodes = nodes;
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
    if (dot && node.state === "live") {
      dot.classList.add("reached");
      if (!this.reduced && p) {
        // One short ping when a node answers: the only motion that is not a camera move.
        const ping = el("circle", { cx: p[0], cy: p[1], r: 1, class: "ping" }, this.selLayer);
        ping.dataset.px = 18;
        setTimeout(() => ping.remove(), 1300);
      }
    }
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
      m.partner = p;
      el("title", {}, m).textContent = `${p.name}: ${KIND_WORDS[p.kind] || "agreement"} with ${p.of}`;
      const label = html("div", "map-label minor agreement", (p.city || p.name).replace(/\s*\(.*\)$/, ""), this.labels);
      this.overlays.push({ el: label, at, side: "right", minor: true, agreement: true });
      html("li", "agreement", `${p.name}${p.city ? `, ${p.city}` : ""}: official partner of ${p.of} (${KIND_WORDS[p.kind] || "agreement"}), no node yet`, this.root.places);
    }
  }

  finish(nodes, matchCount, partners = []) {
    this.crawlNodes = nodes;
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
        const dest = known?.place && this.dots[known.place];
        if (dest) {
          dest.classList.add("dest");
          dest.dataset.px = 8;
        }
      }
    }
    this.routes.querySelectorAll(".seg.halo").forEach((h) => h.remove());
    this.routes.querySelectorAll(".seg.route").forEach((s) => {
      const halo = el("path", { d: partial(s.curve, 1), class: "seg halo", "data-to": s.dataset.to });
      halo.curve = s.curve;
      this.routes.prepend(halo);
    });
    // End on the answer. "Your route" is the path to the farthest stop with matching calls (the
    // one the heading names), numbered 1…n, framed alone, with the rest of the search faded;
    // "Whole search" frames and shows everything that was asked.
    const all = nodes.map((n) => this.position(n, nodes)).filter(Boolean);
    const path = this.routePath(nodes, matchCount);
    const route = path.map((n) => this.position(n, nodes)).filter(Boolean);
    if (this.legend && !this.legendTouched) this.legend.open = false;
    // Europe stays the main view: stops beyond it (Hamilton, Guangzhou) get an edge marker, not
    // a zoomed-out world. "Whole search" still frames everything.
    const h = this.home;
    const inEurope = route.filter((p) => p[0] >= h.x && p[0] <= h.x + h.w && p[1] >= h.y && p[1] <= h.y + h.h);
    let routeView = null;
    if (route.length) {
      if (inEurope.length === route.length || !inEurope.length) routeView = this.routeBox(route);
      else routeView = inEurope.length >= 2 ? this.routeBox(inEurope) : { ...h };
    }
    this.views = { route: routeView, all: all.length ? this.boxOf(all, 0.16, 70) : null };
    this.drawStops(path, nodes);
    if (!this.views.route && !this.views.all) {
      // No stop has a place on the map (a start node the visitor typed in, skipped): keep the default view.
      if (this.viewBar) this.viewBar.hidden = true;
      this.setMode(null);
      this.fly(this.home);
      return;
    }
    this.showViewButtons();
    this.setMode(this.views.route ? "route" : "all");
    this.fly(this.views.route || this.views.all);
  }

  /** The route's camera box: generous top pad, plus a pixel margin so no badge sits on the frame edge. */
  routeBox(points) {
    const f = this.fitted(this.boxOf(points, 0.18, 70));
    const k = f.w / Math.max(this.root.map.clientWidth, 1);
    const m = 14 * k;
    return { x: f.x - m, y: f.y - m, w: f.w + 2 * m, h: f.h + 2 * m };
  }

  /** Say what the map shows now, for screen readers (the polite region #map-status). */
  announce(text) {
    const status = document.querySelector("#map-status");
    if (status) status.textContent = text;
  }

  /** The crawl nodes from the start to the farthest stop with matching calls, in order. */
  routePath(nodes, matchCount) {
    const withMatch = nodes.filter((n) => n.state === "live" && matchCount(n.base) > 0);
    if (!withMatch.length) return [];
    const far = withMatch.reduce((a, b) => (b.hop > a.hop ? b : a));
    const path = [];
    for (let walk = far; walk && !path.includes(walk); walk = nodes.find((n) => n.base === walk.parent) || null) path.unshift(walk);
    return path;
  }

  /** Remove the route's badges, chips and edge markers. */
  clearStops() {
    for (const b of this.badges) b.el.remove();
    this.badges = [];
    for (const l of Object.values(this.liveLabels || {})) l.classList.remove("on-route");
    this.chipBar?.remove();
    this.chipBar = null;
    for (const e of this.edges) e.el.remove();
    this.edges = [];
    this.routeSegs?.forEach((s) => s.classList.remove("on-path"));
    this.routeSegs = [];
  }

  /**
   * Number the route's stops on the map, list them as chips under it, and, when the first
   * stops sit close together (Europe seen from the whole world).
   */
  drawStops(path, nodes) {
    this.clearStops();
    this.routeNodes = [];
    if (!path.length) {
      this.updateUnder();
      return;
    }
    this.routeNodes = path;
    const stops = path.map((n, i) => {
      const known = this.config.nodes.find((c) => c.origins.includes(n.origin));
      return { node: n, n: i + 1, id: known?.id || null, at: this.position(n, nodes) };
    });
    // Badges: one per place; two stops in the same city (a university and its lab) share one.
    const groups = [];
    for (const s of stops) {
      if (!s.at) continue;
      const g = groups.find((x) => Math.hypot(x.at[0] - s.at[0], x.at[1] - s.at[1]) < 0.5);
      if (g) g.stops.push(s); else groups.push({ at: s.at, stops: [s] });
    }
    for (const g of groups) {
      const el2 = html("span", "stop-badge", g.stops.map((s) => s.n).join(","), this.labels);
      el2.title = g.stops.map((s) => `${s.n}. ${s.node.label}`).join(", ");
      // A university shares its lab's label: point both node ids at the badge.
      const ids = new Set(g.stops.map((s) => s.id).filter(Boolean));
      for (const s of g.stops) {
        const known = this.config.nodes.find((c) => c.id === s.id);
        const lab = known?.place && this.config.nodes.find((c) => c.place === known.place && c.kind !== "university");
        if (lab) ids.add(lab.id);
      }
      this.badges.push({ el: el2, at: g.at, nodes: [...ids], stops: g.stops });
      for (const id of ids) this.liveLabels[id]?.classList.add("on-route");
    }
    // Segments on the path get the strongest line, .
    for (const s of stops) {
      for (const seg of this.routes.querySelectorAll(`.seg[data-to="${CSS.escape(s.node.base)}"]`)) {
        seg.classList.add("on-path");
        this.routeSegs.push(seg);
      }
    }

    // The chips under the map: "UniTrento › Trento › … › Hamilton"; a chip flies to its stop.
    this.chipBar = html("nav", "map-route");
    this.chipBar.setAttribute("aria-label", "Your route, stop by stop");
    html("span", "map-route-head", "Your route:", this.chipBar);
    const list = html("ol", "route-chips", null, this.chipBar);
    stops.forEach((s, i) => {
      const li = html("li", null, null, list);
      if (i) html("span", "sep", "›", li).setAttribute("aria-hidden", "true");
      const b = html("button", "chip route-chip", null, li);
      b.type = "button";
      html("span", "n", String(s.n), b).setAttribute("aria-hidden", "true");
      html("span", null, s.node.label, b);
      b.setAttribute("aria-label", `Stop ${s.n}: ${s.node.label}. Show on the map`);
      if (!s.at) { b.disabled = true; return; }
      b.addEventListener("click", () => {
        this.setMode("route");
        this.markView(null);
        b.setAttribute("aria-current", "location");
        if (this.onSelectNode) this.onSelectNode(s.node.base, b);
        else this.fly(this.boxOf([s.at], 0.2, 70));
        this.announce(`Showing stop ${s.n} of ${stops.length}: ${s.node.label}`);
      });
    });
    this.under.prepend(this.chipBar);

    // Edge markers: a stop outside the frame gets an arrow at the frame border; a click flies there.
    for (const g of groups) {
      const first = g.stops[0];
      const names = g.stops.map((x) => {
        const place = this.config.nodes.find((c) => c.id === x.id)?.place;
        const country = COUNTRY[place];
        return `${x.node.label.replace(/\s*\(.*\)$/, "")}${country ? `, ${country}` : ""}`;
      });
      const name = [...new Set(names)].join(" / ");
      const nums = g.stops.map((x) => x.n).join(", ");
      const word = g.stops.length > 1 ? "stops" : "stop";
      const b = html("button", "map-edge", null, this.labels);
      b.type = "button";
      b.hidden = true;
      const arrow = html("span", "arrow", "\u2192", b);
      arrow.setAttribute("aria-hidden", "true");
      html("span", null, `${name} (${word} ${nums})`, b);
      b.setAttribute("aria-label", `${word.charAt(0).toUpperCase()}${word.slice(1)} ${nums}: ${name}, outside this view. Fly there`);
      b.addEventListener("click", () => {
        this.setMode("route");
        this.markView(null);
        const chip = this.chipBar?.querySelectorAll(".route-chip")[stops.indexOf(first)] || b;
        if (this.onSelectNode) this.onSelectNode(first.node.base, chip);
        else this.fly(this.boxOf([g.at], 0.2, 70));
        this.announce(`Showing ${word} ${nums}: ${name}`);
      });
      this.edges.push({ el: b, arrow, at: g.at });
    }
    this.updateUnder();
  }

  /**
   * Route stops that are off the frame: a marker on the frame border, on the line from the
   * frame's centre towards the stop, with an arrow that points the way. Stops in view get none.
   */
  applyEdges(FW, FH, blockers) {
    const placed = [];
    if (!this.edges.length) return placed;
    const v = this.view;
    for (const e of this.edges) {
      const x = (e.at[0] - v.x) / v.w * FW, y = (e.at[1] - v.y) / v.h * FH;
      const out = x < 0 || x > FW || y < 0 || y > FH;
      e.el.hidden = !out;
      if (!out) continue;
      const w = e.el.offsetWidth, h = e.el.offsetHeight, m = 8;
      const dx = x - FW / 2, dy = y - FH / 2;
      const t = Math.min((FW / 2 - m - w / 2) / Math.max(Math.abs(dx), 1e-6), (FH / 2 - m - h / 2) / Math.max(Math.abs(dy), 1e-6));
      let cx = FW / 2 + dx * t, cy = FH / 2 + dy * t;
      // Keep clear of the zoom buttons, the legend and other edge markers: slide along the border.
      const clash = (cx0, cy0) => [...blockers, ...placed].some((r) => cx0 + w / 2 > r.l && cx0 - w / 2 < r.r && cy0 + h / 2 > r.t && cy0 - h / 2 < r.b);
      const slideX = Math.abs(dy) * FW > Math.abs(dx) * FH; // on the top or bottom border
      for (let i = 1; i < 40 && clash(cx, cy); i += 1) {
        const step = (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 8;
        const nx = slideX ? Math.min(Math.max(FW / 2 + dx * t + step, m + w / 2), FW - m - w / 2) : cx;
        const ny = slideX ? cy : Math.min(Math.max(FH / 2 + dy * t + step, m + h / 2), FH - m - h / 2);
        if (!clash(nx, ny)) { cx = nx; cy = ny; break; }
      }
      placed.push({ l: cx - w / 2, r: cx + w / 2, t: cy - h / 2, b: cy + h / 2 });
      e.el.style.left = `${cx - w / 2}px`;
      e.el.style.top = `${cy - h / 2}px`;
      e.arrow.style.transform = `rotate(${Math.atan2(y - cy, x - cx)}rad)`;
    }
    return placed;
  }

  /** "route" fades the rest of the search; "all" shows it; null is the plain map. */
  setMode(key) {
    this.mode = key;
    this.root.map.classList.toggle("route-mode", key === "route");
    this.chipBar?.querySelectorAll("[aria-current]").forEach((c) => c.removeAttribute("aria-current"));
  }

  updateUnder() {
    if (!this.under) return;
    this.under.hidden = !(this.chipBar || (this.viewBar && !this.viewBar.hidden));
  }

  showViewButtons() {
    if (!this.viewBar) {
      this.viewBar = html("div", "map-views", null, this.under);
      this.viewBar.setAttribute("role", "group");
      this.viewBar.setAttribute("aria-label", "Map view");
      for (const [key, text] of [["route", "Your route"], ["all", "Whole search"]]) {
        const b = html("button", null, text, this.viewBar);
        b.type = "button";
        b.dataset.view = key;
        b.addEventListener("click", () => {
          if (!this.views?.[key]) return;
          this.setMode(key);
          this.fly(this.views[key]);
          this.markView(key);
          const n = this.badges.reduce((t, g) => t + g.stops.length, 0);
          this.announce(key === "route" ? `Showing your route: ${n} stop${n === 1 ? "" : "s"}, other nodes dimmed` : "Showing the whole search: every node that was asked");
        });
      }
    }
    this.viewBar.hidden = false;
    const routeBtn = this.viewBar.querySelector('[data-view="route"]');
    routeBtn.hidden = !this.views.route;
    this.markView(this.views.route ? "route" : "all");
    this.updateUnder();
  }

  markView(key) {
    if (!this.viewBar) return;
    for (const b of this.viewBar.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.view === key));
  }
}
