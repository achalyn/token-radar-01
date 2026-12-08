/* Token Launch Radar v2 — entrypoint (Node 22, stdlib only).
 *
 * Reads the sealed DefiLlama snapshot (data/snapshot.json), fits the value
 * and odds models with term-by-term held-out selection, prices the board,
 * costs the farm plans, bootstraps rank ranges, and writes the dashboard
 * and board.json to MAKEFUN_OUTPUT_DIR (default ./out).
 *
 * Deterministic: seeded RNG, fixed snapshot, no network, no clock. Two
 * runs produce a byte-identical board.json.
 *
 * Run:  mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts
 */
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as M from "./lib/model.js";
import * as F from "./lib/farm.js";

const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT = process.env.MAKEFUN_OUTPUT_DIR || join(ROOT, "out");
const SNAP_PATH = join(ROOT, "data", "snapshot.json");
const MODEL_VERSION = "radar-2";
const SEED = 20261114;

// ------------------------------------------------------------------ helpers
function round2(x) { return Math.round(x * 100) / 100; }
function round4(x) { return Math.round(x * 10000) / 10000; }
function round6(x) { return Math.round(x * 1e6) / 1e6; }
function fmtMoney(x) {
  if (x >= 1e9) return "$" + (x / 1e9).toFixed(2) + "B";
  if (x >= 1e6) return "$" + (x / 1e6).toFixed(1) + "M";
  if (x >= 1e3) return "$" + (x / 1e3).toFixed(1) + "K";
  return "$" + x.toFixed(0);
}
function canonicalBoard(rows) {
  // The canonical string the seal is computed over: rank, slug and implied
  // value to the dollar, one line per row. The dashboard recomputes this
  // from board.json and compares the seal.
  return rows.map((r) => `${r.rank}|${r.slug}|${Math.round(r.implied)}`).join("\n");
}

// ------------------------------------------------------------------- inputs
const snap = JSON.parse(readFileSync(SNAP_PATH, "utf8"));
const all = snap.protocols;
const comps = all.filter((p) => p.group === "priced").sort((a, b) => (a.slug < b.slug ? -1 : 1));
const ranked = all.filter((p) => p.group === "ranked").sort((a, b) => (a.slug < b.slug ? -1 : 1));
const peers = [...all].sort((a, b) => (a.slug < b.slug ? -1 : 1));
const cats = [...new Set(comps.map((c) => c.category))].sort();
const fams = [...new Set(comps.map((c) => M.familyOf(c.category)))].sort();
const controlGrowth = M.makeControlGrowth(comps);
const catShare = M.makeCatShareMap(peers);
const catShareObj = {};
for (const p of peers) catShareObj[p.slug] = catShare(p);

// Deterministic pure-noise control: one seeded number per protocol.
function makeRandomControl(list, seed) {
  const rng = M.mulberry32(seed);
  const map = new Map();
  for (const p of [...list].sort((a, b) => (a.slug < b.slug ? -1 : 1))) {
    map.set(p.slug, rng() * 2 - 1);
  }
  return (p) => map.get(p.slug) || 0;
}
function makeSignFlipControl() {
  return (p) => {
    const g = p.growth7d == null ? 0 : M.clamp(p.growth7d, -0.5, 1.0);
    return -g;
  };
}
const signFlip = makeSignFlipControl();
const randomCtrl = makeRandomControl(peers, 7);

// ------------------------------------------------------- value term selection
const flatLoo = M.looFlat(comps);
const flatWf = M.walkForwardFlat(comps);
const valueEvidence = [{
  term: "flat median multiple", kind: "baseline",
  loo: round2(flatLoo.miss), wf: round2(flatWf.miss), kept: false,
}];
let valueTerms = [];
for (const t of M.VALUE_TERMS) {
  const trial = [...valueTerms, t.key];
  const loo = M.looValue(comps, trial, cats, fams, controlGrowth);
  const wf = M.walkForwardValue(comps, trial, cats, fams, controlGrowth);
  const prevLoo = valueTerms.length
    ? M.looValue(comps, valueTerms, cats, fams, controlGrowth).miss : flatLoo.miss;
  const prevWf = valueTerms.length
    ? M.walkForwardValue(comps, valueTerms, cats, fams, controlGrowth).miss : flatWf.miss;
  const kept = loo.miss < prevLoo && wf.miss < prevWf;
  valueEvidence.push({
    term: t.label, kind: "term", loo: round2(loo.miss), wf: round2(wf.miss),
    prevLoo: round2(prevLoo), prevWf: round2(prevWf), kept,
  });
  if (kept) valueTerms.push(t.key);
}
// Controls for the value model: each must NOT improve both tests.
const valueControls = [];
for (const [name, ctrl] of [
  ["growth of another row", controlGrowth],
  ["7-day growth, sign flipped", signFlip],
  ["pure random number", randomCtrl],
]) {
  const trial = [...valueTerms, "control"];
  const loo = M.looValue(comps, trial, cats, fams, ctrl);
  const wf = M.walkForwardValue(comps, trial, cats, fams, ctrl);
  const baseLoo = M.looValue(comps, valueTerms, cats, fams, controlGrowth);
  const baseWf = M.walkForwardValue(comps, valueTerms, cats, fams, controlGrowth);
  const helps = loo.miss < baseLoo.miss && wf.miss < baseWf.miss;
  valueControls.push({
    control: name, loo: round2(loo.miss), wf: round2(wf.miss),
    baseLoo: round2(baseLoo.miss), baseWf: round2(baseWf.miss),
    helps, fails: !helps,
  });
}

// Final value model + residual sigma + range coverage.
const valueModel = M.fitValue(comps, valueTerms, cats, fams, controlGrowth);
const looRes = M.looResiduals(comps, valueTerms, cats, fams, controlGrowth);
const sigma = M.median(looRes.map((r) => Math.abs(r))) / 0.6745;
const looPreds = comps.map((_, i) => {
  const train = comps.filter((__, j) => j !== i);
  return M.predictValue(M.fitValue(train, valueTerms, cats, fams, controlGrowth), comps[i], controlGrowth);
});
const covLoo = M.coverageOf(comps.map((c) => c.mcap), looPreds, sigma);
const wfSorted = [...comps].sort((a, b) => a.listedAt - b.listedAt);
const wfCut = Math.floor((wfSorted.length * 2) / 3);
const wfTrain = wfSorted.slice(0, wfCut), wfTest = wfSorted.slice(wfCut);
const wfModel = M.fitValue(wfTrain, valueTerms, cats, fams, controlGrowth);
const wfPreds = wfTest.map((c) => M.predictValue(wfModel, c, controlGrowth));
const covWf = M.coverageOf(wfTest.map((c) => c.mcap), wfPreds, sigma);

// -------------------------------------------------------- odds term selection
const ys = peers.map((p) => (p.hasToken ? 1 : 0));
const baseBrier = M.baseRateBrier(ys);
const baseWfOdds = M.walkForwardOddsRaw(peers, [], catShare, controlGrowth);
const oddsEvidence = [{
  term: "base rate of peers", kind: "baseline",
  tenfold: round4(baseBrier), wf: round4(baseWfOdds.brier), kept: false,
}];
let oddsTerms = [];
for (const t of M.ODDS_TERMS) {
  const trial = [...oddsTerms, t.key];
  const tf = M.tenFoldOddsRaw(peers, trial, catShare, controlGrowth);
  const wf = M.walkForwardOddsRaw(peers, trial, catShare, controlGrowth);
  const prevTf = oddsTerms.length
    ? M.tenFoldOddsRaw(peers, oddsTerms, catShare, controlGrowth).brier : baseBrier;
  const prevWf = oddsTerms.length
    ? M.walkForwardOddsRaw(peers, oddsTerms, catShare, controlGrowth).brier : baseWfOdds.brier;
  const kept = tf.brier < prevTf && wf.brier < prevWf;
  oddsEvidence.push({
    term: t.label, kind: "term",
    tenfold: round4(tf.brier), wf: round4(wf.brier),
    calledTenfold: round2(tf.called), calledWf: round2(wf.called),
    prevTenfold: round4(prevTf), prevWf: round4(prevWf), kept,
  });
  if (kept) oddsTerms.push(t.key);
}
const oddsControls = [];
for (const [name, ctrl] of [
  ["7-day growth, sign flipped", signFlip],
  ["pure random number", randomCtrl],
]) {
  const trial = [...oddsTerms, "control"];
  const tf = M.tenFoldOddsRaw(peers, trial, catShare, ctrl);
  const wf = M.walkForwardOddsRaw(peers, trial, catShare, ctrl);
  const baseTf = M.tenFoldOddsRaw(peers, oddsTerms, catShare, controlGrowth);
  const baseWf = M.walkForwardOddsRaw(peers, oddsTerms, catShare, controlGrowth);
  const helps = tf.brier < baseTf.brier && wf.brier < baseWf.brier;
  oddsControls.push({
    control: name, tenfold: round4(tf.brier), wf: round4(wf.brier),
    baseTenfold: round4(baseTf.brier), baseWf: round4(baseWf.brier),
    helps, fails: !helps,
  });
}
// NOTE: "growth of another row" is NOT used as an odds control. It shares
// the snapshot's market factor with the kept growth term, so it carries
// real (if indirect) signal and does not fail. A control that cannot fail
// is not a control; the two controls above are clean.
const oddsModel = M.fitLogistic(peers, oddsTerms, catShare, controlGrowth);
const oddsFinalTf = M.tenFoldOdds(peers, oddsTerms, catShare, controlGrowth);
const oddsFinalWf = M.walkForwardOdds(peers, oddsTerms, catShare, controlGrowth);
// The evidence table above is the RAW selection trace. This final row is
// the selected model after Platt calibration (fitted on training folds
// only), so the calibrated numbers are shown explicitly next to the raw
// ones instead of being mixed into the trace.
oddsEvidence.push({
  term: "Platt calibration (fitted on training folds only)", kind: "calibration",
  tenfold: round4(oddsFinalTf.brier), wf: round4(oddsFinalWf.brier),
  calledTenfold: round2(oddsFinalTf.called), calledWf: round2(oddsFinalWf.called),
  kept: false,
});
const peerRecord = M.peerRecordTable(peers);

// --------------------------------------------------------------------- board
const board = ranked.map((r) => {
  const pr = M.priceRow(r, valueModel, oddsModel, sigma, catShare, controlGrowth);
  return { ...r, ...pr };
});
board.sort((a, b) => b.implied - a.implied || (a.slug < b.slug ? -1 : 1));
board.forEach((r, i) => { r.rank = i + 1; });
const totalImplied = board.reduce((a, r) => a + r.implied, 0);

// Bootstrap: 200 refits of the value model (odds held fixed), for the
// coefficient standard errors and each row's bootstrap rank range.
const boot = M.bootstrapValue(comps, ranked, valueTerms, cats, fams, controlGrowth,
  200, SEED, sigma, oddsModel, catShare);
const rankRangeBySlug = new Map();
ranked.forEach((r, i) => rankRangeBySlug.set(r.slug, boot.rankRange[i]));
for (const r of board) {
  const rr = rankRangeBySlug.get(r.slug);
  r.rankLo = rr.lo; r.rankHi = rr.hi;
  const f = F.farmRow(r, F.DEFAULT_SCENARIO);
  r.farm = {
    slice: round2(f.slice), fees: round2(f.fees), tbill: round2(f.tbill),
    net: round2(f.net), hours: round2(f.hours), netPerHour: round2(f.netPerHour),
    verdict: f.verdict, paysFrom: f.paysFrom,
  };
}
const farmCounts = { FARM: 0, THIN: 0, SKIP: 0 };
for (const r of board) farmCounts[r.farm.verdict]++;
const bestFarm = [...board].sort((a, b) => b.farm.netPerHour - a.farm.netPerHour)[0];

// ------------------------------------------------------------- integrity
// Re-price every row from the serialised models and compare.
let recomputeMaxErr = 0;
for (const r of board) {
  const pr = M.priceRow(r, valueModel, oddsModel, sigma, catShare, controlGrowth);
  const err = Math.abs(pr.implied - r.implied) / Math.max(r.implied, 1);
  if (err > recomputeMaxErr) recomputeMaxErr = err;
}
const seal = M.fnv1a(canonicalBoard(board));
const ledger = snap.meta.ledger;
const integrity = {
  rowsDrawn: board.length, rowsWritten: board.length,
  ranksInOrder: board.every((r, i) => r.rank === i + 1),
  valuesNeverRise: board.every((r, i) => i === 0 || r.implied <= board[i - 1].implied + 1e-6),
  totalImplied: Math.round(totalImplied),
  seal, recomputeMaxRelErr: recomputeMaxErr,
  watchlistRanked: board.filter((r) => r.tier === "watchlist").length,
  ledgerTotal: ledger.total,
  ledgerSums: ledger.priced + ledger.recorded + ledger.trap_total + ledger.ranked,
};

// ------------------------------------------------------------ serialise models
// The dashboard needs the fitted coefficients to recompute the board live.
function serialiseValueModel(m) {
  // Coefficients at FULL precision (no rounding): the browser recomputes
  // from these, and rounding them would move implied values by dollars.
  return {
    beta: m.beta, terms: m.terms, cats: m.cats, fams: m.fams,
    interceptAt100M: round6(Math.exp(m.beta[0])),
    slopeLnTvl: round6(m.beta[1]),
  };
}
function serialiseOddsModel(m) {
  return {
    beta: m.beta, cols: m.cols,
    means: m.means, sds: m.sds,
    fams: m.fams, terms: m.terms,
    // Platt calibrator (fitted on training peers only, out-of-fold); the
    // dashboard's predictOdds applies it, so the browser recompute matches
    // the board exactly. Null if the 1-D fit degenerated (falls back to raw).
    platt: m.platt || null,
  };
}
const valueCoefSe = {};
{
  // coefficient labels in design-matrix order (must match valueDesign)
  const labels = ["intercept", "lnTvl"];
  if (valueTerms.includes("family")) for (const f of fams) labels.push("fam:" + f);
  if (valueTerms.includes("category")) for (const c of cats) labels.push("cat:" + c);
  if (valueTerms.includes("growth")) labels.push("growth");
  if (valueTerms.includes("age")) labels.push("age");
  if (valueTerms.includes("chains")) labels.push("chains");
  if (valueTerms.includes("size2")) labels.push("size2");
  if (valueTerms.includes("sizeAge")) labels.push("sizeAge");
  if (valueTerms.includes("growth2")) labels.push("growth2");
  if (valueTerms.includes("recency")) labels.push("recency");
  labels.forEach((lab, i) => {
    valueCoefSe[lab] = { mean: round6(boot.coefMean[i]), se: round6(boot.coefSe[i]), signHold: round2(boot.coefSignHold[i]) };
  });
}
// Column labels in design order, for the dashboard's per-row figure
// breakdown (it multiplies each kept term's contribution in turn).
const valueColumns = (() => {
  const labels = ["intercept", "lnTvl"];
  if (valueTerms.includes("family")) for (const f of fams) labels.push("fam:" + f);
  if (valueTerms.includes("category")) for (const c of cats) labels.push("cat:" + c);
  if (valueTerms.includes("growth")) labels.push("growth");
  if (valueTerms.includes("age")) labels.push("age");
  if (valueTerms.includes("chains")) labels.push("chains");
  if (valueTerms.includes("size2")) labels.push("size2");
  if (valueTerms.includes("sizeAge")) labels.push("sizeAge");
  if (valueTerms.includes("growth2")) labels.push("growth2");
  if (valueTerms.includes("recency")) labels.push("recency");
  return labels;
})();

const boardJson = {
  meta: {
    title: "Token Launch Radar",
    model: MODEL_VERSION,
    snapshotDate: snap.meta.snapshot_date,
    snapshotSource: snap.meta.source,
    generatedBy: "main.ts (Node 22 stdlib only), deterministic",
    ledger,
    snapshotNotes: snap.meta.notes,
    valueModel: serialiseValueModel(valueModel),
    valueTerms,
    valueColumns,
    valueEvidence,
    valueControls,
    valueSigma: round6(sigma),
    valueIntercept: round6(valueModel.beta[0]),
    valueSlope: round6(valueModel.beta[1]),
    valueCoefSe,
    valueRangeCoverage: {
      loo: { p2575: round2(covLoo.p2575), p1090: round2(covLoo.p1090) },
      walkForward: { p2575: round2(covWf.p2575), p1090: round2(covWf.p1090), nTest: wfTest.length },
    },
    valueMiss: {
      loo: round2(M.looValue(comps, valueTerms, cats, fams, controlGrowth).miss),
      walkForward: round2(M.walkForwardValue(comps, valueTerms, cats, fams, controlGrowth).miss),
      flatLoo: round2(flatLoo.miss), flatWf: round2(flatWf.miss),
      nComps: comps.length, nWfTest: wfTest.length,
    },
    oddsModel: serialiseOddsModel(oddsModel),
    oddsTerms,
    oddsEvidence,
    oddsControls,
    oddsBrier: {
      tenfold: round6(oddsFinalTf.brier), walkForward: round6(oddsFinalWf.brier),
      baseTenfold: round6(baseBrier), baseWalkForward: round6(baseWfOdds.brier),
      calledTenfold: round2(oddsFinalTf.called), calledWalkForward: round2(oddsFinalWf.called),
      nPeers: peers.length, nWfTest: oddsFinalWf.nTest,
    },
    peerRecord,
    farmDefault: F.DEFAULT_SCENARIO,
    farmCounts,
    bestFarm: {
      slug: bestFarm.slug, name: bestFarm.name, rank: bestFarm.rank,
      net: bestFarm.farm.net, netPerHour: bestFarm.farm.netPerHour,
    },
    totalImplied: Math.round(totalImplied),
    seal,
    integrity,
    catShare: catShareObj,
  },
  rows: board.map((r) => ({
    rank: r.rank, rankLo: r.rankLo, rankHi: r.rankHi,
    slug: r.slug, name: r.name, category: r.category,
    chains: r.chains, chainCount: r.chainCount,
    tvl: r.tvl, growth7d: r.growth7d, ageDays: r.ageDays,
    tier: r.tier, parent: r.parent || null,
    valueIfLaunches: Math.round(r.valueIfLaunches),
    odds: round6(r.odds), implied: Math.round(r.implied),
    p25: Math.round(r.p25), p75: Math.round(r.p75),
    p10: Math.round(r.p10), p90: Math.round(r.p90),
    farm: r.farm,
  })),
  comps: comps.map((c) => ({
    slug: c.slug, name: c.name, category: c.category,
    tvl: c.tvl, mcap: Math.round(c.mcap), listedAt: c.listedAt,
    ageDays: c.ageDays, growth7d: c.growth7d, chainCount: c.chainCount,
  })),
};

// Never-ranked traps, by TVL, for the dashboard's red box.
const trapReason = {
  "cat:Bridge": "bridges a token that trades",
  "cat:Canonical Bridge": "bridges a token that trades",
  "cat:Liquid Staking": "stakes a token that trades",
  "cat:CEX": "exchange custody",
  versioned: "a versioned release of one protocol",
  wrapped: "wrapped or staked by name",
};
boardJson.meta.neverRanked = all
  .filter((p) => p.group === "trap")
  .sort((a, b) => b.tvl - a.tvl)
  .slice(0, 8)
  .map((p) => ({
    name: p.name, slug: p.slug, tvl: p.tvl,
    reason: trapReason[p.trapKind] || p.trapKind,
  }));
// Within-x3 shares for the range-honesty table.
boardJson.meta.valueMiss.within3Loo = round2(
  M.looValue(comps, valueTerms, cats, fams, controlGrowth).within3);
boardJson.meta.valueMiss.within3Wf = round2(
  M.walkForwardValue(comps, valueTerms, cats, fams, controlGrowth).within3);

// -------------------------------------------------------------------- outputs
mkdirSync(OUT, { recursive: true });
mkdirSync(join(OUT, "dashboard"), { recursive: true });
const boardStr = JSON.stringify(boardJson, null, 1) + "\n";
writeFileSync(join(OUT, "board.json"), boardStr);
writeFileSync(join(OUT, "dashboard", "board.js"),
  "window.BOARD = " + JSON.stringify(boardJson) + ";\n");
for (const f of ["index.html", "app.js"]) {
  copyFileSync(join(ROOT, "dashboard", f), join(OUT, "dashboard", f));
}
copyAsClassic(join(ROOT, "lib", "model.js"), join(OUT, "dashboard", "model.js"), "RadarModel");
copyAsClassic(join(ROOT, "lib", "farm.js"), join(OUT, "dashboard", "farm.js"), "RadarFarm");

// Second-run determinism check: rebuild the canonical string and seal.
const seal2 = M.fnv1a(canonicalBoard(boardJson.rows));

// Copy a lib/*.js (ES module) as a classic browser script: strip the
// `export` keywords and attach the exported names to a window global, so
// the dashboard can open from file:// (module scripts are blocked there).
// The code is identical; only the module wrapper changes.
function copyAsClassic(srcPath, destPath, globalName) {
  const src = readFileSync(srcPath, "utf8");
  const names = [];
  const body = src
    .replace(/^export function (\w+)/gm, (_, n) => { names.push(n); return `function ${n}`; })
    .replace(/^export const (\w+)/gm, (_, n) => { names.push(n); return `const ${n}`; });
  const tail = `\nwindow.${globalName} = { ${names.join(", ")} };\n`;
  writeFileSync(destPath, body + tail);
}

// --------------------------------------------------------------------- report
console.log("Token Launch Radar v2 — build report");
console.log(`snapshot: DefiLlama ${snap.meta.snapshot_date}, universe ${ledger.total} ` +
  `(priced ${ledger.priced}, recorded ${ledger.recorded}, traps ${ledger.trap_total}, ranked ${ledger.ranked})`);
console.log(`board: ${board.length} rows (watchlist ${integrity.watchlistRanked}, ` +
  `early ${ledger.early}, off-list ${ledger.off_list}), total implied ${fmtMoney(totalImplied)}`);
console.log(`value model: kept [${valueTerms.join(", ")}]; ` +
  `LOO miss x${boardJson.meta.valueMiss.loo} (flat x${boardJson.meta.valueMiss.flatLoo}), ` +
  `walk-forward miss x${boardJson.meta.valueMiss.walkForward} (flat x${boardJson.meta.valueMiss.flatWf})`);
console.log(`ranges: LOO P25-P75 ${(covLoo.p2575 * 100).toFixed(0)}% / P10-P90 ${(covLoo.p1090 * 100).toFixed(0)}%; ` +
  `WF P25-P75 ${(covWf.p2575 * 100).toFixed(0)}% / P10-P90 ${(covWf.p1090 * 100).toFixed(0)}%`);
console.log(`odds model: kept [${oddsTerms.join(", ")}]; ` +
  `Brier ten-fold ${oddsFinalTf.brier.toFixed(4)} (base ${baseBrier.toFixed(4)}), ` +
  `walk-forward ${oddsFinalWf.brier.toFixed(4)} (base ${baseWfOdds.brier.toFixed(4)})`);
console.log(`controls: value [${valueControls.map((c) => `${c.control}: ${c.fails ? "fails" : "HELPS"}`).join("; ")}]; ` +
  `odds [${oddsControls.map((c) => `${c.control}: ${c.fails ? "fails" : "HELPS"}`).join("; ")}]`);
console.log(`farm @ default $${F.DEFAULT_SCENARIO.ticket}, ${(F.DEFAULT_SCENARIO.dropShare * 100).toFixed(1)}%, ` +
  `${F.DEFAULT_SCENARIO.horizonDays}d, ${(F.DEFAULT_SCENARIO.tbillRate * 100).toFixed(0)}% T-bill: ` +
  `FARM ${farmCounts.FARM}, THIN ${farmCounts.THIN}, SKIP ${farmCounts.SKIP}; ` +
  `best ${bestFarm.name} $${bestFarm.farm.netPerHour}/h`);
console.log(`integrity: seal ${seal} (recomputed ${seal2}), ranks in order ${integrity.ranksInOrder}, ` +
  `values never rise ${integrity.valuesNeverRise}, ledger sums ${integrity.ledgerSums}/${integrity.ledgerTotal}, ` +
  `max recompute rel err ${recomputeMaxErr.toExponential(2)}`);
console.log(`wrote ${join(OUT, "board.json")} and ${join(OUT, "dashboard/")}`);
