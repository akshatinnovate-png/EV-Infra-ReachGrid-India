/* Planning modes and shared constraints: e-bus depots, district freight, DISCOM capacity, bankability,
 * 2025 population merge, aspirational-district priority. Run: node tests/modes.test.js */
const assert = require("assert");
const path = require("path");
global.window = global;
require(path.join(__dirname, "../data/india.js"));
require(path.join(__dirname, "../data/roads.js"));
require(path.join(__dirname, "../data/pop2025.js"));
require(path.join(__dirname, "../data/aspirational.js"));
require(path.join(__dirname, "../data/state/maharashtra.js"));
require(path.join(__dirname, "../data/state/chhattisgarh.js"));
const E = require("../js/engine.js"), Rg = require("../js/region.js"), PM = require("../js/pmedrive.js"), MD = require("../js/modes.js");
const india = window.RG_INDIA, roads = window.RG_ROADS, MH = window.RG_STATE.maharashtra, CG = window.RG_STATE.chhattisgarh;

let pass = 0, fail = 0;
function t(name, fn) { try { const t0 = Date.now(); fn(); pass++; console.log(`  ✓ ${name} (${Date.now() - t0} ms)`); } catch (e) { fail++; console.log(`  ✗ ${name}\n    ${e.message.split("\n").join("\n    ")}`); } }
const opts = (o = {}) => ({ ...E.DEFAULTS, budgetLakh: 1000, pm: { ...PM.DEFAULTS }, ...o });
const analyse = (sd, did, o, extra = {}) => Rg.analyse({ india, stateData: sd, roads, districtIds: [did], opts: o, ...extra });
const pune = MH.districts.find(d => d.id === "maharashtra.pune");

console.log("Data");
t("2025 population: every district has a factor, national total in a plausible band", () => {
  const P = window.RG_POP2025.districts, ids = india.districts.map(d => d.id);
  assert(ids.every(id => P[id] && P[id][1] > 0), "factor for every district");
  const tot = ids.reduce((a, id) => a + P[id][0], 0);
  assert(tot > 13.5e8 && tot < 15.5e8, "2025 total " + tot);
  assert(window.RG_POP2025.meta.licence === "CC BY 4.0");
});
t("aspirational districts: 112, all present in the boundaries, Bastar and Gadchiroli among them", () => {
  const ids = window.RG_ASPIRATIONAL.ids, have = new Set(india.districts.map(d => d.id));
  assert.strictEqual(ids.length, 112); assert.strictEqual(new Set(ids).size, 112);
  assert(ids.every(id => have.has(id)), "unknown id");
  assert(ids.includes("chhattisgarh.bastar") && ids.includes("maharashtra.gadchiroli"));
});

console.log("Population year and priority");
t("2025 population scales cells (more people newly covered), coverage shares unchanged", () => {
  const a = analyse(MH, "maharashtra.pune", opts({ popYear: 2011 })), b = analyse(MH, "maharashtra.pune", opts({ popYear: 2025 }));
  const f = window.RG_POP2025.districts["maharashtra.pune"][1];
  assert(Math.abs(b.ctx.base.total / a.ctx.base.total - f) < 1e-6, "cells scaled by the district factor");
  assert(Math.abs(b.ctx.base.coverage - a.ctx.base.coverage) < 1e-9, "share unchanged within one district");
  assert.strictEqual(b.ctx.popYear, 2025);
});
t("aspirational weight shifts a state plan towards aspirational districts", () => {
  const o1 = { ...opts(), budgetLakh: 2500 }, o2 = { ...opts(), budgetLakh: 2500, aspWeight: 3 };
  const run = (o) => { const { ctx, cands } = Rg.analyse({ india, stateData: MH, roads, districtIds: null, opts: o }); const p = E.runScenarios(ctx, cands, o).greedy; return { ctx, p }; };
  const A = run(o1), B = run(o2), asp = new Set(window.RG_ASPIRATIONAL.ids);
  const inAsp = (R) => { const ix = new E.GridIndex(R.ctx.cells.map(c => ({ lat: c[1], lng: c[0] })), 0.05); return R.p.selected.filter(c => { const n = ix.nearest(c.lat, c.lng, 30); return n && asp.has(R.ctx.cellDistrict[n.i]); }).length; };
  assert(B.ctx.prio && !A.ctx.prio, "priority array only when weighted");
  assert(inAsp(B) >= inAsp(A), `weighted ${inAsp(B)} vs unweighted ${inAsp(A)}`);
});

console.log("Grid capacity");
t("CSV parser: header aliases, bad rows skipped", () => {
  const r = MD.parseGridCapacity("Latitude,Longitude,Spare_kVA,Feeder\n18.5,73.85,250,F1\n18.6,73.9,abc,F2\n91,73,10,F3\n");
  assert.strictEqual(r.points.length, 1); assert.strictEqual(r.points[0].name, "F1"); assert.strictEqual(r.errors.length, 2);
  assert(MD.parseGridCapacity("a,b\n1,2").errors.length);
});
t("exclude policy blocks short sites; shared feeders are never over-allocated", () => {
  const a0 = analyse(MH, "maharashtra.pune", opts());
  const pts = a0.cands.slice(0, 300).map((c, i) => ({ lat: c.lat + 0.0005, lng: c.lng, kva: i % 3 ? 150 : 40, name: "DT" + i, key: "g" + (i % 50) }));
  const o = opts(), a1 = analyse(MH, "maharashtra.pune", o, { gridCap: { points: pts, cfg: { policy: "exclude" } } });
  assert(a1.ctx.gridCap.applied && a1.ctx.gridCap.blocked > 0);
  const P = E.runScenarios(a1.ctx, a1.cands, o);
  for (const k of ["greedy", "equity", "score"]) {
    assert(!P[k].selected.some(c => c.blocked), k + " picked a blocked site");
    const used = new Map(); for (const c of P[k].selected) if (c.cap) used.set(c.cap.key, (used.get(c.cap.key) || 0) + c.cap.need);
    for (const c of P[k].selected) if (c.cap) assert(used.get(c.cap.key) <= c.cap.limit + 1e-6, `${k}: feeder ${c.cap.key} over capacity`);
  }
});
t("upgrade policy keeps the site and adds the shortfall cost", () => {
  const a0 = analyse(MH, "maharashtra.pune", opts()), c0 = a0.cands[0];
  const a1 = analyse(MH, "maharashtra.pune", opts(), { gridCap: { points: [{ lat: c0.lat, lng: c0.lng, kva: 1, name: "tiny", key: "t" }], cfg: { policy: "upgrade", upgradeLakhPerKva: 0.05 } } });
  const c1 = a1.cands.find(c => c.id === c0.id);
  assert.strictEqual(c1.gridCap.status, "upgrade"); assert(Math.abs(c1.cost - c0.cost - c1.gridCap.upgradeLakh) < 1e-6);
});

console.log("Bankable mode");
t("bankable plan only uses sites that pay back within the limit; tighter limit, fewer sites", () => {
  const o = opts({ bankYears: 7 }), a = analyse(MH, "maharashtra.pune", o), P = E.runScenarios(a.ctx, a.cands, o);
  assert(P.bankable && P.bankable.selected.length > 0);
  assert(P.bankable.selected.every(c => c.bank.ok && c.bank.payback <= 7));
  const o2 = opts({ bankYears: 2 }), a2 = analyse(MH, "maharashtra.pune", o2);
  assert(a2.ctx.bank.bankable <= a.ctx.bank.bankable);
});
t("sales are capped by station capacity (utilisation ceiling)", () => {
  const A = require("../js/advanced.js"), o = opts(), a = analyse(MH, "maharashtra.pune", o);
  for (const c of a.cands.slice(0, 50)) { const ce = A.commercialEstimate(c, a.ctx, o, null); assert(ce.sessionsDay <= PM.ratingKw(c.arch) * 24 * 0.15 / o.commercial.kwhPerSession + 1e-9); }
});

console.log("e-Bus depots");
t("depots respect capacity, charge every bus overnight, sit near bus stations or towns", () => {
  const B = MD.busDepotPlan({ cells: pune.cells, sites: pune.sites, places: pune.places, gridIdx: Rg.gridIndex(india), fleet: 300 });
  assert.strictEqual(B.depots.reduce((a, d) => a + d.buses, 0), 300);
  assert(B.depots.every(d => d.buses <= B.cfg.busesPerDepot), "capacity");
  const need = B.cfg.kmPerDay * B.cfg.kwhPerKm, perCharger = B.cfg.chargerKw * B.cfg.efficiency * B.cfg.windowH;
  assert(B.depots.every(d => d.chargers * perCharger >= d.buses * need - 1e-6), "energy fits the window");
  assert(B.depots.every(d => ["bus", "town", "cell"].includes(d.type)));
  assert(B.totals.mw > 0 && B.totals.costLakh > 0);
});

console.log("Freight inside a district");
t("every highway point is covered by an existing or new heavy-duty station (Bastar)", () => {
  const sd = CG.districts.find(d => d.id === "chhattisgarh.bastar"), a = analyse(CG, "chhattisgarh.bastar", opts());
  const hd = []; for (const d of CG.districts) for (const x of d.chargers) if ((x[4] || 0) >= 120) hd.push({ lat: x[0], lng: x[1], kw: x[4] });
  const F = MD.districtFreightPlan({ roads: a.ctx.roads, geoms: [sd.geom], hd, sites: sd.sites, rangeKm: 150, pm: PM.DEFAULTS });
  assert(F.highwayKm > 0, "district has highways");
  assert.strictEqual(F.uncoveredKm, 0, "uncovered km");
  assert(F.stations.every(s => s.pm.arch === "highway"));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
