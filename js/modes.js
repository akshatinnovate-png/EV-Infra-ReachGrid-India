/* ReachGrid India: planning modes beyond public charging, and the shared constraints. No DOM.
 *   busDepotPlan        e-bus depot charging for a city fleet (PM-eBus Sewa style depot, behind-the-meter)
 *   districtFreightPlan heavy-duty (e-truck / e-bus) stations so no stretch of a district's highways is beyond range
 *   parseGridCapacity   DISCOM feeder / distribution-transformer spare capacity from a CSV
 *   applyGridCapacity   snaps candidate sites to that capacity: blocks them, or charges an upgrade
 *   bankability         payback of each candidate for a charge point operator after subsidy */
(function (root) {
  "use strict";
  const isNode = typeof module !== "undefined" && module.exports;
  const E = isNode ? require("./engine.js") : root.RGEngine;
  const PM = isNode ? require("./pmedrive.js") : root.RGPMEDrive;

  /* ---------------- e-bus depots ---------------- */
  const BUS_DEFAULTS = {
    fleet: null,                 // buses to charge; null = from the district's e-bus forecast (min 20)
    busesPerDepot: 80,           // depot capacity (assumption; typical city depots hold 50–120 buses)
    kmPerDay: 200,               // daily duty per bus (assumption)
    kwhPerKm: 1.2,               // 12 m e-bus energy use incl. HVAC (assumption)
    chargerKw: 120,              // depot charger rating, CCS-II
    windowH: 6,                  // overnight charging window, hours
    efficiency: 0.92,            // charger + battery round-trip
    upstreamLakhPerMW: 60,       // HT connection and depot substation, ₹ lakh per MW (assumption; replace with DISCOM estimate)
    civilLakhPerDepot: 40,       // parking, canopy, cabling per depot (assumption)
  };
  /** buses one charger can fully recharge in the window */
  function busesPerCharger(cfg) {
    const need = cfg.kmPerDay * cfg.kwhPerKm;                 // kWh per bus per day
    return Math.max(1, Math.floor((cfg.chargerKw * cfg.efficiency * cfg.windowH) / need));
  }
  /**
   * cells: [[lon, lat, pop]] demand cells; sites: OSM sites [lat, lng, type, cat, name, note]; places: [[name, lon, lat, pop]];
   * gridIdx: substation index (optional). Depots are placed by greedy k-median on population (dead-mileage proxy),
   * starting from bus stations, then town centres, and charged a penalty for distance to a substation.
   */
  function busDepotPlan({ cells, sites = [], places = [], gridIdx = null, fleet, cfg: c0 } = {}) {
    const cfg = { ...BUS_DEFAULTS, ...(c0 || {}) };
    const N = Math.max(1, Math.round(fleet || cfg.fleet || 20));
    const k = Math.max(1, Math.ceil(N / cfg.busesPerDepot));
    const cands = [];
    for (const x of sites) if (x[2] === "bus") cands.push({ lat: x[0], lng: x[1], name: String(x[4] || "Bus station").split(";")[0], type: "bus" });
    for (const p of places.slice(0, 30)) cands.push({ lat: p[2], lng: p[1], name: `${p[0]} (town edge)`, type: "town" });
    if (!cands.length) for (const c of cells.slice(0, 50)) cands.push({ lat: c[1], lng: c[0], name: "Depot site (survey)", type: "cell" });
    for (const s of cands) { const g = gridIdx ? gridIdx.nearest(s.lat, s.lng, 80) : null; s.gridKm = g ? g.d : null; }
    const W = cells.reduce((a, c) => a + c[2], 0) || 1;
    const dist = (s, c) => E.hav(s.lat, s.lng, c[1], c[0]);
    const best = new Float64Array(cells.length).fill(Infinity), chosen = [];
    for (let j = 0; j < k && j < cands.length; j++) {
      let pick = null;
      for (const s of cands) {
        if (chosen.includes(s)) continue;
        let cost = 0; for (let i = 0; i < cells.length; i++) cost += cells[i][2] * Math.min(best[i], dist(s, cells[i]));
        cost = cost / W + (s.gridKm == null ? 15 : Math.max(0, s.gridKm - 2) * 1.5);   // km-equivalent penalty for a long feeder
        if (!pick || cost < pick.cost) pick = { s, cost };
      }
      if (!pick) break;
      chosen.push(pick.s);
      for (let i = 0; i < cells.length; i++) best[i] = Math.min(best[i], dist(pick.s, cells[i]));
    }
    // buses per depot proportional to the population each depot is nearest to
    const share = chosen.map(() => 0);
    for (let i = 0; i < cells.length; i++) { let b = 0, bd = Infinity; chosen.forEach((s, j) => { const d = dist(s, cells[i]); if (d < bd) { bd = d; b = j; } }); share[b] += cells[i][2]; }
    const bpc = busesPerCharger(cfg), evse = PM.EVSE_BENCHMARK_LAKH[cfg.chargerKw] || PM.EVSE_BENCHMARK_LAKH[120];
    // buses in proportion to the population each depot is nearest to, capped at depot capacity (excess moves to others)
    const cap = cfg.busesPerDepot, alloc = share.map(x => N * x / W);
    for (let it = 0; it < 20; it++) {
      let over = 0; alloc.forEach((v, j) => { if (v > cap) { over += v - cap; alloc[j] = cap; } });
      if (over < 1e-6) break;
      const room = alloc.map(v => Math.max(0, cap - v)), R = room.reduce((a, b) => a + b, 0); if (!R) break;
      alloc.forEach((v, j) => { alloc[j] += over * room[j] / R; });
    }
    // whole buses by largest remainder, never above capacity
    const whole = alloc.map(v => Math.min(cap, Math.floor(v + 1e-9)));
    let rest = N - whole.reduce((a, b) => a + b, 0);
    for (const j of alloc.map((v, j) => j).sort((a, b) => (alloc[b] - Math.floor(alloc[b])) - (alloc[a] - Math.floor(alloc[a])))) { if (rest <= 0) break; if (whole[j] < cap) { whole[j]++; rest--; } }
    for (let j = 0; rest > 0 && j < whole.length; j++) { const add = Math.min(rest, cap - whole[j]); whole[j] += add; rest -= add; }
    const depots = chosen.map((s, j) => {
      const buses = whole[j];
      const chargers = Math.ceil(buses / bpc), mw = chargers * cfg.chargerKw / 1000;
      const cost = chargers * evse + mw * cfg.upstreamLakhPerMW + cfg.civilLakhPerDepot;
      return { ...s, buses, chargers, mw, mwhDay: buses * cfg.kmPerDay * cfg.kwhPerKm / 1000, costLakh: cost, kva: mw * 1000 / 0.95 };
    }).filter(d => d.buses > 0);
    const sum = (f) => depots.reduce((a, d) => a + f(d), 0);
    return { cfg, fleet: N, busesPerCharger: bpc, depots, totals: { depots: depots.length, chargers: sum(d => d.chargers), mw: sum(d => d.mw), mwhDay: sum(d => d.mwhDay), costLakh: sum(d => d.costLakh) } };
  }

  /* ---------------- freight inside a district ---------------- */
  /**
   * roads: [[type, [[lon,lat]...]]] (major highways only are used); geoms: district geometries; hd: existing heavy-duty
   * chargers [{lat,lng,kw,name}]; sites: OSM sites. Greedy set cover: every highway point inside the district must be
   * within half the usable heavy-vehicle range of a heavy-duty charger (so a truck passing through is never stranded).
   */
  function districtFreightPlan({ roads = [], geoms = [], hd = [], sites = [], rangeKm = 150, reservePct = 20, pm } = {}) {
    const reach = rangeKm * (1 - reservePct / 100) / 2;
    const inside = (x, y) => geoms.some(g => E.pointInGeom(x, y, g));
    const pts = [];
    for (const [t, co] of roads) {
      if (t > 2) continue;
      let acc = 0;
      for (let i = 1; i < co.length; i++) {
        const [x0, y0] = co[i - 1], [x1, y1] = co[i], seg = E.hav(y0, x0, y1, x1); let s = 2 - acc;
        while (s <= seg) { const f = s / seg, x = x0 + (x1 - x0) * f, y = y0 + (y1 - y0) * f; if (inside(x, y)) pts.push({ lat: y, lng: x }); s += 2; }
        acc = (acc + seg) % 2;
      }
    }
    const covered = (p, s) => E.hav(p.lat, p.lng, s.lat, s.lng) <= reach;
    let open = pts.filter(p => !hd.some(h => covered(p, h)));
    const usedHd = hd.filter(h => pts.some(p => covered(p, h)));
    const C = [];
    for (const x of sites) if (["toll", "omc", "fuel", "bus"].includes(x[2])) C.push({ lat: x[0], lng: x[1], cat: x[3], type: x[2], name: x[4] || ({ toll: "Toll plaza", omc: "PSU fuel outlet", fuel: "Fuel outlet", bus: "Bus station" })[x[2]] });
    for (let i = 0; i < pts.length; i += 5) C.push({ ...pts[i], cat: "C", type: "highway", name: "Highway point" });
    const stations = [];
    while (open.length && stations.length < 50) {
      let best = null;
      for (const c of C) {
        const n = open.filter(p => covered(p, c)).length;
        const sc = n * ((c.cat === "A" || c.cat === "B") ? 1.15 : 1);      // prefer Category B (EVSE subsidy) on ties
        if (n && (!best || sc > best.sc)) best = { c, n, sc };
      }
      if (!best) break;
      stations.push({ ...best.c, pm: PM.costSite({ arch: "highway", site: { cat: best.c.cat || "C" } }, pm), servesKm: best.n * 2 });
      open = open.filter(p => !covered(p, best.c));
    }
    return { highwayKm: pts.length * 2, reachKm: reach, used: usedHd, stations, uncoveredKm: open.length * 2, summary: PM.summarise(stations.map(s => ({ pm: s.pm }))) };
  }

  /* ---------------- DISCOM grid capacity ---------------- */
  /** CSV with columns lat, lng (or lon), spare_kva and optional name / feeder / id. Returns {points, errors}. */
  function parseGridCapacity(text) {
    const lines = String(text || "").split(/\r?\n/).filter(l => l.trim());
    if (!lines.length) return { points: [], errors: ["empty file"] };
    const split = (l) => l.split(",").map(x => x.trim().replace(/^"|"$/g, ""));
    const h = split(lines[0]).map(x => x.toLowerCase());
    const col = (...names) => h.findIndex(x => names.includes(x));
    const iLat = col("lat", "latitude"), iLng = col("lng", "lon", "long", "longitude"), iK = col("spare_kva", "spare kva", "kva", "available_kva", "headroom_kva");
    const iN = col("name", "feeder", "dt", "id", "transformer");
    if (iLat < 0 || iLng < 0 || iK < 0) return { points: [], errors: ["need columns lat, lng and spare_kva"] };
    const points = [], errors = [];
    lines.slice(1).forEach((l, n) => {
      const r = split(l), lat = +r[iLat], lng = +r[iLng], kva = +r[iK];
      if (!isFinite(lat) || !isFinite(lng) || !isFinite(kva) || lat < 5 || lat > 38 || lng < 66 || lng > 99) { errors.push(`row ${n + 2}: skipped`); return; }
      points.push({ lat, lng, kva: Math.max(0, kva), name: iN >= 0 ? r[iN] : `point ${n + 1}`, key: `g${n}` });
    });
    return { points, errors };
  }
  const GRID_DEFAULTS = { radiusKm: 1.5, pf: 0.95, policy: "upgrade", upgradeLakhPerKva: 0.05, unknown: "keep" };
  /** kVA a site draws: its PM E-DRIVE archetype rating, or the generic hardware when PM costing is off */
  function siteKva(c, opts, pf) {
    const kw = c.arch ? PM.ratingKw(c.arch) : ({ dc60: 60, dc30: 30, ac22: 44 })[opts.hardware] || 60;
    return kw / pf;
  }
  /**
   * Snaps each candidate to the nearest capacity point within radius. Sites on a point share its spare kVA (the
   * optimiser tracks what earlier picks used). policy "exclude": a site needing more than the point has is blocked;
   * "upgrade": it stays, with the shortfall charged at upgradeLakhPerKva. Sites with no point in range are kept
   * (capacity unknown) or blocked when unknown = "exclude".
   */
  function applyGridCapacity(cands, points, opts, cfg0) {
    const cfg = { ...GRID_DEFAULTS, ...(cfg0 || {}) };
    if (!points || !points.length) return { applied: false };
    const idx = new E.GridIndex(points, 0.05);
    let blocked = 0, upgraded = 0, unknown = 0, ok = 0;
    for (const c of cands) {
      const need = siteKva(c, opts, cfg.pf), n = idx.nearest(c.lat, c.lng, cfg.radiusKm);
      if (!n) { unknown++; c.gridCap = { status: "unknown", need }; if (cfg.unknown === "exclude") { c.blocked = true; blocked++; } continue; }
      const p = points[n.i];
      if (need <= p.kva) { ok++; c.gridCap = { status: "ok", need, point: p, km: n.d }; c.cap = { key: p.key, need, limit: p.kva }; continue; }
      if (cfg.policy === "exclude") { blocked++; c.blocked = true; c.gridCap = { status: "blocked", need, point: p, km: n.d }; continue; }
      const up = (need - p.kva) * cfg.upgradeLakhPerKva;
      upgraded++; c.gridCap = { status: "upgrade", need, point: p, km: n.d, upgradeLakh: up };
      if (c.costOverride == null) c.cost += up;
    }
    return { applied: true, points: points.length, ok, upgraded, blocked, unknown, cfg };
  }

  /* ---------------- bankability ---------------- */
  /** payback for a charge point operator: outlay after PM E-DRIVE subsidy (or the site cost) over net yearly margin */
  function bankability(cands, ctx, opts, commercialEstimate) {
    const yrs = opts.bankYears || 7;
    let ok = 0;
    for (const c of cands) {
      const ce = commercialEstimate(c, ctx, opts, null);
      const outlay = c.pm ? Math.max(0.01, c.pm.net + (c.gridCap && c.gridCap.upgradeLakh || 0)) : c.cost;
      const payback = ce.netLakh > 0 ? outlay / ce.netLakh : null;
      c.bank = { payback, outlay, netLakh: ce.netLakh, sessionsDay: ce.sessionsDay, ok: payback != null && payback <= yrs };
      if (c.bank.ok) ok++;
    }
    return { years: yrs, bankable: ok, of: cands.length };
  }

  const API = { BUS_DEFAULTS, GRID_DEFAULTS, busesPerCharger, busDepotPlan, districtFreightPlan, parseGridCapacity, applyGridCapacity, siteKva, bankability };
  if (isNode) module.exports = API; else root.RGModes = API;
})(typeof self !== "undefined" ? self : this);
