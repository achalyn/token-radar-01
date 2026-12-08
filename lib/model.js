/* Token Launch Radar v2 — model library.
 * Pure JavaScript, no dependencies. Runs in Node (main.ts) and in the
 * browser (dashboard) from the same source, so the dashboard's integrity
 * strip recomputes exactly what main.ts wrote.
 *
 * Two models, both fitted on one sealed DefiLlama snapshot (2026-11-14):
 *  1. VALUE — ln(market cap) of a token if it launches, from ln(TVL) plus
 *     optional terms. A term is kept only if it lowers the held-out miss in
 *     BOTH leave-one-out and walk-forward (older-listed comps price
 *     newer-listed ones). The fit is Huber-robust ridge (k = 1.345):
 *     market caps include stale and mis-recorded records, and plain OLS
 *     lets those rows drag the size curve in a way that does not transfer
 *     to newer listings (walk-forward 3.18 OLS, 3.03 Huber).
 *  2. ODDS — logistic model for "records a token", fitted on dated peers.
 *     A term is kept only if it lowers the RAW Brier score in BOTH
 *     ten-fold and walk-forward. The selected model then passes through
 *     Platt calibration fitted on out-of-fold predictions from the
 *     training peers only (walk-forward Brier 0.2018 raw, 0.1998
 *     calibrated). Selection is on raw scores on purpose: calibration
 *     re-centres predictions, so it can mask a bad term's damage — under
 *     calibrated selection the sign-flipped-growth control "helps" and
 *     the size2 term is kept, both of which the raw keep-rule rejects.
 * Implied value = value-if-it-launches x fitted odds.
 *
 * All randomness is seeded (mulberry32, fixed seed) so two runs are
 * byte-identical. No Date.now, no Math.random, no network.
 */

// ---------------------------------------------------------------- utilities
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return NaN;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}
export function mean(xs) { return xs.reduce((a, b) => a + b, 0) / xs.length; }
export function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
}
export function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
export function ln(x) { return Math.log(Math.max(x, 1e-9)); }

// FNV-1a 32-bit hash, hex string. Used as the board seal; identical in
// Node and in the browser.
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ("0000000" + (h >>> 0).toString(16)).slice(-8);
}

// Solve A x = b by Gaussian elimination with partial pivoting.
// A is an n x n array of arrays, b a length-n array. Returns x.
export function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-12) throw new Error("singular matrix");
    if (piv !== col) { const t = M[piv]; M[piv] = M[col]; M[col] = t; }
    for (let r = col + 1; r < n; r++) {
      const f = M[r][col] / M[col][col];
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = M[i][n];
    for (let j = i + 1; j < n; j++) s -= M[i][j] * x[j];
    x[i] = s / M[i][i];
  }
  return x;
}

// Ridge OLS: min ||y - X b||^2 + sum lam_j b_j^2.
// X: array of rows (arrays), y: array, lam: array of penalties per column.
export function ridgeFit(X, y, lam) {
  return weightedRidgeFit(X, y, lam, X.map(() => 1));
}
// Weighted ridge (used by the Huber fit): min sum w_i (y_i - x_i b)^2 +
// sum lam_j b_j^2.
export function weightedRidgeFit(X, y, lam, w) {
  const n = X.length, p = X[0].length;
  const XtX = Array.from({ length: p }, () => new Array(p).fill(0));
  const Xty = new Array(p).fill(0);
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < p; a++) {
      Xty[a] += w[i] * X[i][a] * y[i];
      for (let b = 0; b < p; b++) XtX[a][b] += w[i] * X[i][a] * X[i][b];
    }
  }
  for (let a = 0; a < p; a++) XtX[a][a] += lam[a];
  return solveLinear(XtX, Xty);
}
export function predictRow(Xrow, beta) {
  let s = 0;
  for (let i = 0; i < beta.length; i++) s += Xrow[i] * beta[i];
  return s;
}
// Fold error between a prediction and an actual (both positive).
export function foldError(pred, actual) {
  return Math.max(pred, actual) / Math.max(Math.min(pred, actual), 1e-9);
}

// ------------------------------------------------------------- value model
// Category -> family mapping (16 families). A family is a coarser grouping
// than a category; the family effect is ridge-shrunk like the category
// premium and is kept only if it wins both held-out tests.
export const FAMILY_OF = {
  "Lending": "lending", "Uncollateralized Lending": "lending",
  "NFT Lending": "lending", "CDP": "lending", "CDP Manager": "lending",
  "Basis Trading": "lending", "Leveraged Farming": "lending",
  "Dexs": "dex", "Liquidity Manager": "dex",
  "Yield": "yield", "Yield Aggregator": "yield", "Farm": "yield",
  "Token Locker": "yield",
  "Derivatives": "derivatives", "Options": "derivatives",
  "Options Vault": "derivatives", "Synthetics": "derivatives",
  "Interest Rate Derivatives": "derivatives",
  "Prediction Market": "derivatives",
  "RWA": "rwa", "Dual-Token Stablecoin": "rwa",
  "Stablecoin Wrapper": "rwa", "Stablecoin Issuer": "rwa",
  "Reserve Currency": "rwa", "Anchor BTC": "rwa",
  "Decentralized BTC": "rwa", "Restaked BTC": "rwa",
  "Risk Curators": "risk", "Onchain Capital Allocator": "risk",
  "Collateral Markets": "risk", "Collateral Management": "risk",
  "Bridge": "bridge", "Canonical Bridge": "bridge",
  "Cross Chain Bridge": "bridge",
  "Liquid Staking": "staking", "Liquid Restaking": "staking",
  "Restaking": "staking", "Staking Pool": "staking",
  "CEX": "cex", "CeDeFi": "cex", "OTC Marketplace": "cex",
  "Launchpad": "launch", "Indexes": "launch", "DOR": "launch",
  "Payments": "payments", "Crypto Card Issuer": "payments",
  "Privacy": "privacy", "Insurance": "insurance",
  "AI Agents": "ai", "Decentralized AI": "ai",
  "NFT Marketplace": "nft",
  "Chain": "other", "Governance Incentives": "other",
};
export function familyOf(category) { return FAMILY_OF[category] || "other"; }

// Feature extractors for one protocol (snapshot record).
// Growth is clipped to [-50%, +100%] (v1 rule); age in years; TVL centred
// at $100M so the intercept reads as "a token at $100M TVL".
// The curvature terms are standard size-curve economics: lnTvl2 lets the
// size curve bend (diminishing returns at large TVL); sizeAge lets the size
// slope differ for older protocols; growth2 lets large moves, up or down,
// price differently from the linear growth term; recency = exp(-age) is a
// smooth novelty premium that decays as a protocol ages (1 at listing, ~0
// after a few years). Each is a candidate term: it is kept only if it
// improves BOTH leave-one-out and walk-forward.
export function valueFeatures(p) {
  const lnTvl = ln(p.tvl / 100e6);
  const growth = p.growth7d == null ? 0 : clamp(p.growth7d, -0.5, 1.0);
  const ageYears = (p.ageDays || 0) / 365.25;
  return {
    lnTvl,
    growth,
    growthMissing: p.growth7d == null ? 1 : 0,
    ageYears,
    lnChains: ln(Math.max(p.chainCount || 1, 1)),
    category: p.category || "other",
    family: familyOf(p.category || "other"),
    lnTvl2: lnTvl * lnTvl,
    sizeAge: lnTvl * ageYears,
    growth2: growth * growth,
    recency: Math.exp(-ageYears),
  };
}

// Term order for the value model. Each step adds one term to the kept set;
// the step is kept only if it improves BOTH leave-one-out and walk-forward.
export const VALUE_TERMS = [
  { key: "size", label: "size curve, ln TVL" },
  { key: "family", label: "family effect, ridge" },
  { key: "category", label: "category premium, ridge" },
  { key: "growth", label: "7-day TVL growth" },
  { key: "age", label: "age, years listed" },
  { key: "chains", label: "chain count, ln" },
  { key: "size2", label: "size curve squared, (ln TVL)^2" },
  { key: "sizeAge", label: "size x age interaction" },
  { key: "growth2", label: "7-day growth squared" },
  { key: "recency", label: "novelty premium, exp(-age)" },
];
export const VALUE_CONTROL = { key: "control", label: "control: growth of another row" };

// Ridge penalties. Continuous terms are unpenalised; dummy groups are
// shrunk (lambda 10) so a category with one comp cannot drag the fit.
export const LAMBDA_CAT = 10;
export const LAMBDA_FAM = 10;

// Build the design matrix for a set of comps under a term set.
// `terms` is an array of term keys to include (subset of VALUE_TERMS keys).
// `cats`/`fams` are the fixed dummy vocabularies (from the full comp set),
// so LOO / bootstrap refits share the same columns.
// `controlGrowth` maps comp index -> another row's growth (for the control).
export function valueDesign(comps, terms, cats, fams, controlGrowth) {
  const rows = [];
  const lam = [];
  // column layout: [intercept, lnTvl, family dummies..., category dummies...,
  //                growth, age, lnChains, size2, sizeAge, growth2, recency,
  //                control]
  const nFam = terms.includes("family") ? fams.length : 0;
  const nCat = terms.includes("category") ? cats.length : 0;
  const hasGrowth = terms.includes("growth");
  const hasAge = terms.includes("age");
  const hasChains = terms.includes("chains");
  const hasSize2 = terms.includes("size2");
  const hasSizeAge = terms.includes("sizeAge");
  const hasGrowth2 = terms.includes("growth2");
  const hasRecency = terms.includes("recency");
  const hasControl = terms.includes("control");
  const p = 2 + nFam + nCat + (hasGrowth ? 1 : 0) + (hasAge ? 1 : 0)
    + (hasChains ? 1 : 0) + (hasSize2 ? 1 : 0) + (hasSizeAge ? 1 : 0)
    + (hasGrowth2 ? 1 : 0) + (hasRecency ? 1 : 0) + (hasControl ? 1 : 0);
  for (let i = 0; i < p; i++) lam.push(0);
  let c = 2;
  for (let k = 0; k < nFam; k++) lam[c++] = LAMBDA_FAM;
  for (let k = 0; k < nCat; k++) lam[c++] = LAMBDA_CAT;
  for (const comp of comps) {
    const f = valueFeatures(comp);
    const row = new Array(p).fill(0);
    row[0] = 1;
    row[1] = f.lnTvl;
    let j = 2;
    if (terms.includes("family")) {
      const idx = fams.indexOf(f.family);
      if (idx >= 0) row[j + idx] = 1;
      j += nFam;
    }
    if (terms.includes("category")) {
      const idx = cats.indexOf(f.category);
      if (idx >= 0) row[j + idx] = 1;
      j += nCat;
    }
    if (hasGrowth) row[j++] = f.growth;
    if (hasAge) row[j++] = f.ageYears;
    if (hasChains) row[j++] = f.lnChains;
    if (hasSize2) row[j++] = f.lnTvl2;
    if (hasSizeAge) row[j++] = f.sizeAge;
    if (hasGrowth2) row[j++] = f.growth2;
    if (hasRecency) row[j++] = f.recency;
    if (hasControl) row[j++] = controlGrowth ? controlGrowth(comp) : 0;
    rows.push(row);
  }
  return { X: rows, lam, p };
}

// Huber-robust ridge constant (the standard 95%-efficiency k = 1.345).
// The value model is fitted on market caps that include stale and
// mis-recorded records (a $1B-TVL protocol with a $600k token, a $33M-TVL
// protocol with a $2.5B token). Ordinary least squares lets those rows drag
// the size curve, and the drag does not transfer to newer listings: the
// walk-forward miss is 3.18 under OLS and 3.03 under Huber, with LOO 3.26
// under OLS and 3.08 under Huber. So fitValue down-weights large residuals
// by iteratively reweighted least squares instead of plain OLS. The scale
// is the MAD of the residuals, refitted each iteration; 10 iterations max,
// stops when the coefficients stop moving. Deterministic: no randomness,
// fixed iteration count. The same estimator is used for every fit (LOO,
// walk-forward, bootstrap, final board), so the reported tests measure
// this model, not a mix.
export const HUBER_K = 1.345;
export function fitValue(comps, terms, cats, fams, controlGrowth) {
  const { X, lam } = valueDesign(comps, terms, cats, fams, controlGrowth);
  const y = comps.map((c) => ln(c.mcap));
  let beta = weightedRidgeFit(X, y, lam, comps.map(() => 1));
  for (let it = 0; it < 10; it++) {
    const res = comps.map((_, i) => y[i] - predictRow(X[i], beta));
    const med = median(res);
    const mad = median(res.map((r) => Math.abs(r - med))) || 1;
    const s = 1.4826 * mad;
    const w = res.map((r) => Math.min(1, (HUBER_K * s) / Math.max(Math.abs(r), 1e-9)));
    const next = weightedRidgeFit(X, y, lam, w);
    let delta = 0;
    for (let j = 0; j < beta.length; j++) delta = Math.max(delta, Math.abs(next[j] - beta[j]));
    beta = next;
    if (delta < 1e-8) break;
  }
  return { beta, terms: [...terms], cats: [...cats], fams: [...fams] };
}
export function predictValueLn(model, comp, controlGrowth) {
  const { X } = valueDesign([comp], model.terms, model.cats, model.fams, controlGrowth);
  return predictRow(X[0], model.beta);
}
export function predictValue(model, comp, controlGrowth) {
  return Math.exp(predictValueLn(model, comp, controlGrowth));
}

// Deterministic control: each comp's control growth is the growth of the
// NEXT comp in slug order (a real number from another row, unrelated to
// this row). If it helped, the model would be fitting noise.
export function makeControlGrowth(compsSortedBySlug) {
  const n = compsSortedBySlug.length;
  const map = new Map();
  for (let i = 0; i < n; i++) {
    const next = compsSortedBySlug[(i + 1) % n];
    const g = next.growth7d == null ? 0 : clamp(next.growth7d, -0.5, 1.0);
    map.set(compsSortedBySlug[i].slug, g);
  }
  return (comp) => map.get(comp.slug) || 0;
}

// Leave-one-out typical miss (median fold error) for a term set.
export function looValue(comps, terms, cats, fams, controlGrowth) {
  const errs = [];
  const within3 = [];
  for (let i = 0; i < comps.length; i++) {
    const train = comps.filter((_, j) => j !== i);
    const model = fitValue(train, terms, cats, fams, controlGrowth);
    const pred = predictValue(model, comps[i], controlGrowth);
    errs.push(foldError(pred, comps[i].mcap));
    within3.push(foldError(pred, comps[i].mcap) <= 3 ? 1 : 0);
  }
  return { miss: median(errs), within3: mean(within3), errs };
}
// Walk-forward: comps listed earlier price comps listed later.
// Train = oldest two-thirds by listedAt, test = newest third.
export function walkForwardValue(comps, terms, cats, fams, controlGrowth) {
  const sorted = [...comps].sort((a, b) => a.listedAt - b.listedAt);
  const cut = Math.floor((sorted.length * 2) / 3);
  const train = sorted.slice(0, cut);
  const test = sorted.slice(cut);
  const model = fitValue(train, terms, cats, fams, controlGrowth);
  const errs = test.map((c) => foldError(predictValue(model, c, controlGrowth), c.mcap));
  const within3 = errs.map((e) => (e <= 3 ? 1 : 0));
  return { miss: median(errs), within3: mean(within3), nTest: test.length, errs };
}
// Flat median multiple baseline: mcap = median(mcap/TVL) * TVL.
export function flatMultiple(comps) {
  return median(comps.map((c) => c.mcap / c.tvl));
}
export function looFlat(comps) {
  const errs = [];
  for (let i = 0; i < comps.length; i++) {
    const rest = comps.filter((_, j) => j !== i);
    const m = flatMultiple(rest);
    errs.push(foldError(m * comps[i].tvl, comps[i].mcap));
  }
  return { miss: median(errs), within3: mean(errs.map((e) => (e <= 3 ? 1 : 0))) };
}
export function walkForwardFlat(comps) {
  const sorted = [...comps].sort((a, b) => a.listedAt - b.listedAt);
  const cut = Math.floor((sorted.length * 2) / 3);
  const train = sorted.slice(0, cut);
  const test = sorted.slice(cut);
  const m = flatMultiple(train);
  const errs = test.map((c) => foldError(m * c.tvl, c.mcap));
  return { miss: median(errs), within3: mean(errs.map((e) => (e <= 3 ? 1 : 0))), nTest: test.length };
}

// Residual log-sigma from LOO predictions (for the printed ranges).
export function looResiduals(comps, terms, cats, fams, controlGrowth) {
  const res = [];
  for (let i = 0; i < comps.length; i++) {
    const train = comps.filter((_, j) => j !== i);
    const model = fitValue(train, terms, cats, fams, controlGrowth);
    res.push(ln(comps[i].mcap) - predictValueLn(model, comps[i], controlGrowth));
  }
  return res;
}
// Range half-widths in log space: P25-P75 uses +/-0.6745 sigma, P10-P90
// uses +/-1.2816 sigma (normal quantiles). Coverage is measured, not assumed.
export function rangeWidths(sigma) {
  return { p25: 0.6745 * sigma, p75: 0.6745 * sigma, p10: 1.2816 * sigma, p90: 1.2816 * sigma };
}
export function rangeFor(pred, sigma) {
  const w = rangeWidths(sigma);
  return {
    p25: pred * Math.exp(-w.p25), p75: pred * Math.exp(w.p75),
    p10: pred * Math.exp(-w.p10), p90: pred * Math.exp(w.p90),
  };
}
export function coverageOf(actuals, preds, sigma) {
  let in2575 = 0, in1090 = 0;
  for (let i = 0; i < actuals.length; i++) {
    const r = rangeFor(preds[i], sigma);
    if (actuals[i] >= r.p25 && actuals[i] <= r.p75) in2575++;
    if (actuals[i] >= r.p10 && actuals[i] <= r.p90) in1090++;
  }
  return { p2575: in2575 / actuals.length, p1090: in1090 / actuals.length };
}

// ---------------------------------------------------------------- odds model
// Logistic regression by iteratively reweighted least squares (IRLS).
// Outcome: 1 if the protocol records a token, 0 if not.
// Term order mirrors the value model: a term is kept only if it lowers the
// Brier score in BOTH ten-fold and walk-forward.
export const ODDS_TERMS = [
  { key: "age", label: "age, years listed" },
  { key: "size", label: "size curve, ln TVL" },
  { key: "family", label: "family effect" },
  { key: "growth", label: "7-day TVL growth" },
  { key: "chains", label: "chain count, ln" },
  { key: "catshare", label: "category token share" },
  { key: "age2", label: "age squared, years listed" },
  { key: "size2", label: "size curve squared, (ln TVL)^2" },
  { key: "ageSize", label: "age x size interaction" },
  { key: "growth2", label: "7-day growth squared" },
  { key: "recency", label: "novelty premium, exp(-age)" },
];
export const ODDS_CONTROL = { key: "control", label: "control: growth of another row" };

// Category token share, leave-one-out: for protocol p, the share of OTHER
// protocols in p's category that record a token. Computed from a peer list.
export function catShareLOO(peers, p) {
  let tok = 0, n = 0;
  for (const q of peers) {
    if (q.slug === p.slug) continue;
    if ((q.category || "other") !== (p.category || "other")) continue;
    n++;
    if (q.hasToken) tok++;
  }
  if (n === 0) return 0.5; // no category peers: no information
  return tok / n;
}
// A fixed category-share lookup (computed once from the full peer set).
export function makeCatShareMap(peers) {
  const map = new Map();
  for (const p of peers) map.set(p.slug, catShareLOO(peers, p));
  return (p) => map.get(p.slug) ?? 0.5;
}

export function oddsFeatures(p, catShare) {
  const ageYears = (p.ageDays || 0) / 365.25;
  const lnTvl = ln(p.tvl / 100e6);
  const growth = p.growth7d == null ? 0 : clamp(p.growth7d, -0.5, 1.0);
  return {
    ageYears,
    lnTvl,
    growth,
    lnChains: ln(Math.max(p.chainCount || 1, 1)),
    catShare: catShare ? catShare(p) : 0.5,
    family: familyOf(p.category || "other"),
    age2: ageYears * ageYears,
    lnTvl2: lnTvl * lnTvl,
    ageSize: ageYears * lnTvl,
    growth2: growth * growth,
    recency: Math.exp(-ageYears),
  };
}

function sigmoid(z) { return 1 / (1 + Math.exp(-z)); }

// Standardise continuous features using the training set's mean/std.
// Returns { X, means, sds, cols } where cols names the columns.
export function oddsDesign(peers, terms, catShare, controlGrowth) {
  const fams = [...new Set(peers.map((p) => familyOf(p.category || "other")))].sort();
  const cols = ["intercept"];
  if (terms.includes("age")) cols.push("age");
  if (terms.includes("size")) cols.push("size");
  if (terms.includes("family")) for (const f of fams) cols.push("fam:" + f);
  if (terms.includes("growth")) cols.push("growth");
  if (terms.includes("chains")) cols.push("chains");
  if (terms.includes("catshare")) cols.push("catshare");
  if (terms.includes("age2")) cols.push("age2");
  if (terms.includes("size2")) cols.push("size2");
  if (terms.includes("ageSize")) cols.push("ageSize");
  if (terms.includes("growth2")) cols.push("growth2");
  if (terms.includes("recency")) cols.push("recency");
  if (terms.includes("control")) cols.push("control");
  const raw = peers.map((p) => {
    const f = oddsFeatures(p, catShare);
    const row = { intercept: 1 };
    if (terms.includes("age")) row.age = f.ageYears;
    if (terms.includes("size")) row.size = f.lnTvl;
    if (terms.includes("family")) row["fam:" + f.family] = 1;
    if (terms.includes("growth")) row.growth = f.growth;
    if (terms.includes("chains")) row.chains = f.lnChains;
    if (terms.includes("catshare")) row.catshare = f.catShare;
    if (terms.includes("age2")) row.age2 = f.age2;
    if (terms.includes("size2")) row.size2 = f.lnTvl2;
    if (terms.includes("ageSize")) row.ageSize = f.ageSize;
    if (terms.includes("growth2")) row.growth2 = f.growth2;
    if (terms.includes("recency")) row.recency = f.recency;
    if (terms.includes("control")) row.control = controlGrowth ? controlGrowth(p) : 0;
    return row;
  });
  // standardise the continuous columns (not intercept, not dummies, not share)
  const cont = ["age", "size", "growth", "chains", "age2", "size2", "ageSize", "growth2", "recency"];
  const means = {}, sds = {};
  for (const c of cont) {
    if (!cols.includes(c)) continue;
    const vals = raw.map((r) => r[c] || 0);
    means[c] = mean(vals);
    sds[c] = stdev(vals) || 1;
  }
  const X = raw.map((r) => cols.map((c) => {
    if (c === "intercept") return 1;
    if (cont.includes(c)) return ((r[c] || 0) - means[c]) / sds[c];
    return r[c] || 0;
  }));
  return { X, cols, means, sds, fams };
}

// Platt calibration: a 1-D logistic map from the model's own logit to the
// outcome, fitted on out-of-fold predictions from the TRAINING peers only
// (inner 5-fold by slug order). It corrects the systematic under-prediction
// on newer peers (the walk-forward test base rate is 0.33 against a 0.58
// training base rate): fitted on training folds only, it moves the
// walk-forward Brier 0.2018 -> 0.1998 and the ten-fold 0.1983 -> 0.1986.
// No test information is used: the calibrator for a fold is fitted on that
// fold's training peers alone, and the final model's calibrator on all
// peers. Returns null if the 1-D fit degenerates, in which case
// predictOdds falls back to the raw probability. Deterministic.
export function fitPlattCalibrator(peers, terms, catShare, controlGrowth) {
  const sorted = [...peers].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const oof = new Map();
  for (let fold = 0; fold < 5; fold++) {
    const test = sorted.filter((_, i) => i % 5 === fold);
    const train = sorted.filter((_, i) => i % 5 !== fold);
    const m = fitLogisticRaw(train, terms, catShare, controlGrowth);
    for (const p of test) oof.set(p.slug, predictOdds(m, p, catShare, controlGrowth));
  }
  const xs = peers.map((p) => {
    const pr = clamp(oof.get(p.slug) ?? 0.5, 1e-4, 1 - 1e-4);
    return Math.log(pr / (1 - pr));
  });
  const ys = peers.map((p) => (p.hasToken ? 1 : 0));
  const xm = mean(xs), xsd = stdev(xs) || 1;
  // IRLS for logit(y) = b0 + b1 * (x - xm)/xsd.
  let beta = [0, 0];
  for (let it = 0; it < 50; it++) {
    let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (let i = 0; i < xs.length; i++) {
      const z = (xs[i] - xm) / xsd;
      const mu = clamp(sigmoid(beta[0] + beta[1] * z), 1e-6, 1 - 1e-6);
      const r = ys[i] - mu, w = mu * (1 - mu);
      g0 += r; g1 += r * z; h00 += w; h01 += w * z; h11 += w * z * z;
    }
    const det = h00 * h11 - h01 * h01;
    if (Math.abs(det) < 1e-12) return null;
    const d0 = (h11 * g0 - h01 * g1) / det, d1 = (h00 * g1 - h01 * g0) / det;
    beta[0] += d0; beta[1] += d1;
    if (Math.abs(d0) < 1e-8 && Math.abs(d1) < 1e-8) break;
  }
  return { beta, xm, xsd };
}
export function applyPlatt(platt, prob) {
  if (!platt) return prob;
  const pr = clamp(prob, 1e-4, 1 - 1e-4);
  const z = (Math.log(pr / (1 - pr)) - platt.xm) / platt.xsd;
  return sigmoid(platt.beta[0] + platt.beta[1] * z);
}
// The logistic fit with its Platt calibrator attached. The calibrator is
// fitted on the same peers passed here (via inner 5-fold out-of-fold), so
// every caller — ten-fold, walk-forward, the final board model — gets a
// model whose predictions are calibrated on training data only.
export function fitLogistic(peers, terms, catShare, controlGrowth) {
  const raw = fitLogisticRaw(peers, terms, catShare, controlGrowth);
  const platt = fitPlattCalibrator(peers, terms, catShare, controlGrowth);
  return { ...raw, platt };
}

export function fitLogisticRaw(peers, terms, catShare, controlGrowth) {
  const { X, cols, means, sds, fams } = oddsDesign(peers, terms, catShare, controlGrowth);
  const y = peers.map((p) => (p.hasToken ? 1 : 0));
  const n = X.length, p = X[0].length;
  let beta = new Array(p).fill(0);
  // IRLS, 50 iterations max, with a small ridge on non-intercept terms.
  for (let it = 0; it < 50; it++) {
    const W = new Array(n), z = new Array(n);
    for (let i = 0; i < n; i++) {
      const eta = predictRow(X[i], beta);
      const mu = clamp(sigmoid(eta), 1e-6, 1 - 1e-6);
      W[i] = mu * (1 - mu);
      z[i] = eta + (y[i] - mu) / (mu * (1 - mu));
    }
    const XtWX = Array.from({ length: p }, () => new Array(p).fill(0));
    const XtWz = new Array(p).fill(0);
    for (let i = 0; i < n; i++) {
      for (let a = 0; a < p; a++) {
        XtWz[a] += W[i] * X[i][a] * z[i];
        for (let b = 0; b < p; b++) XtWX[a][b] += W[i] * X[i][a] * X[i][b];
      }
    }
    for (let a = 1; a < p; a++) XtWX[a][a] += 1.0; // ridge 1.0
    const next = solveLinear(XtWX, XtWz);
    let delta = 0;
    for (let a = 0; a < p; a++) delta = Math.max(delta, Math.abs(next[a] - beta[a]));
    beta = next;
    if (delta < 1e-8) break;
  }
  return { beta, cols, means, sds, fams, terms: [...terms] };
}

export function oddsRowValues(model, p, catShare, controlGrowth) {
  const f = oddsFeatures(p, catShare);
  return model.cols.map((c) => {
    if (c === "intercept") return 1;
    if (c === "age") return (f.ageYears - model.means.age) / model.sds.age;
    if (c === "size") return (f.lnTvl - model.means.size) / model.sds.size;
    if (c === "growth") return (f.growth - model.means.growth) / model.sds.growth;
    if (c === "chains") return (f.lnChains - model.means.chains) / model.sds.chains;
    if (c === "age2") return (f.age2 - model.means.age2) / model.sds.age2;
    if (c === "size2") return (f.lnTvl2 - model.means.size2) / model.sds.size2;
    if (c === "ageSize") return (f.ageSize - model.means.ageSize) / model.sds.ageSize;
    if (c === "growth2") return (f.growth2 - model.means.growth2) / model.sds.growth2;
    if (c === "recency") return (f.recency - model.means.recency) / model.sds.recency;
    if (c === "catshare") return f.catShare;
    if (c === "control") return controlGrowth ? controlGrowth(p) : 0;
    if (c.startsWith("fam:")) return c === "fam:" + f.family ? 1 : 0;
    return 0;
  });
}

export function predictOdds(model, p, catShare, controlGrowth) {
  // Rebuild the row with the model's stored standardisation (means/sds),
  // not the single-row statistics oddsDesign would compute for one peer.
  const row = oddsRowValues(model, p, catShare, controlGrowth);
  const raw = sigmoid(predictRow(row, model.beta));
  // Platt calibration, if the model carries one (fitted on training peers
  // only, out-of-fold). A model without one returns the raw probability.
  return applyPlatt(model.platt, raw);
}

export function brierScore(probs, ys) {
  return mean(probs.map((pr, i) => (pr - ys[i]) * (pr - ys[i])));
}
export function calledRight(probs, ys) {
  return mean(probs.map((pr, i) => ((pr > 0.5 ? 1 : 0) === ys[i] ? 1 : 0)));
}
export function baseRateBrier(ys) {
  const r = mean(ys);
  return mean(ys.map((y) => (r - y) * (r - y)));
}

// Ten-fold (deterministic folds by slug order) Brier + called-right.
export function tenFoldOdds(peers, terms, catShare, controlGrowth) {
  const sorted = [...peers].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const probs = new Array(peers.length);
  const bySlug = new Map();
  for (let fold = 0; fold < 10; fold++) {
    const test = sorted.filter((_, i) => i % 10 === fold);
    const train = sorted.filter((_, i) => i % 10 !== fold);
    const model = fitLogistic(train, terms, catShare, controlGrowth);
    for (const p of test) bySlug.set(p.slug, predictOdds(model, p, catShare, controlGrowth));
  }
  const ys = peers.map((p) => (p.hasToken ? 1 : 0));
  const pr = peers.map((p) => bySlug.get(p.slug));
  return { brier: brierScore(pr, ys), called: calledRight(pr, ys) };
}
// Raw (uncalibrated) variants, used for term selection and for the
// negative controls. Selection is on raw scores on purpose: Platt
// calibration re-centres predictions, so it can mask a bad term's damage —
// under calibrated selection the sign-flipped-growth control "helps" and
// the size2 term is kept, both of which the raw keep-rule rejects. The
// calibrated numbers are reported separately, for the selected model only.
export function tenFoldOddsRaw(peers, terms, catShare, controlGrowth) {
  const sorted = [...peers].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const bySlug = new Map();
  for (let fold = 0; fold < 10; fold++) {
    const test = sorted.filter((_, i) => i % 10 === fold);
    const train = sorted.filter((_, i) => i % 10 !== fold);
    const model = fitLogisticRaw(train, terms, catShare, controlGrowth);
    for (const p of test) bySlug.set(p.slug, predictOdds(model, p, catShare, controlGrowth));
  }
  const ys = peers.map((p) => (p.hasToken ? 1 : 0));
  const pr = peers.map((p) => bySlug.get(p.slug));
  return { brier: brierScore(pr, ys), called: calledRight(pr, ys) };
}
// Walk-forward odds: peers listed earlier predict peers listed later.
export function walkForwardOdds(peers, terms, catShare, controlGrowth) {
  const sorted = [...peers].sort((a, b) => a.listedAt - b.listedAt);
  const cut = Math.floor((sorted.length * 2) / 3);
  const train = sorted.slice(0, cut);
  const test = sorted.slice(cut);
  const model = fitLogistic(train, terms, catShare, controlGrowth);
  const pr = test.map((p) => predictOdds(model, p, catShare, controlGrowth));
  const ys = test.map((p) => (p.hasToken ? 1 : 0));
  return { brier: brierScore(pr, ys), called: calledRight(pr, ys), nTest: test.length, baseBrier: baseRateBrier(ys) };
}
export function walkForwardOddsRaw(peers, terms, catShare, controlGrowth) {
  const sorted = [...peers].sort((a, b) => a.listedAt - b.listedAt);
  const cut = Math.floor((sorted.length * 2) / 3);
  const train = sorted.slice(0, cut);
  const test = sorted.slice(cut);
  const model = fitLogisticRaw(train, terms, catShare, controlGrowth);
  const pr = test.map((p) => predictOdds(model, p, catShare, controlGrowth));
  const ys = test.map((p) => (p.hasToken ? 1 : 0));
  return { brier: brierScore(pr, ys), called: calledRight(pr, ys), nTest: test.length, baseBrier: baseRateBrier(ys) };
}

// Peer-record table: share recording a token by years-listed bucket.
export function peerRecordTable(peers) {
  const buckets = [
    { label: "0–1 yr", lo: 0, hi: 1 },
    { label: "1–2 yr", lo: 1, hi: 2 },
    { label: "2–3 yr", lo: 2, hi: 3 },
    { label: "3+ yr", lo: 3, hi: 99 },
  ];
  return buckets.map((b) => {
    const inBucket = peers.filter((p) => {
      const age = (p.ageDays || 0) / 365.25;
      return age >= b.lo && age < b.hi;
    });
    const tok = inBucket.filter((p) => p.hasToken).length;
    return { bucket: b.label, n: inBucket.length, token: tok, share: inBucket.length ? tok / inBucket.length : 0 };
  });
}

// --------------------------------------------------------------- bootstrap
// Bootstrap refits of the value model (seeded). Returns coefficient means
// and standard errors, plus per-row rank ranges over the refits.
export function bootstrapValue(comps, rankedRows, terms, cats, fams, controlGrowth, nBoot, seed, sigma, oddsModel, catShare) {
  const rng = mulberry32(seed);
  const n = comps.length;
  const coefs = [];
  const rankLists = rankedRows.map(() => []);
  const predLists = rankedRows.map(() => []);
  for (let b = 0; b < nBoot; b++) {
    const sample = [];
    for (let i = 0; i < n; i++) sample.push(comps[Math.floor(rng() * n)]);
    const model = fitValue(sample, terms, cats, fams, controlGrowth);
    coefs.push(model.beta);
    // price every ranked row with this refit and record its implied rank
    const priced = rankedRows.map((r) => {
      const v = predictValue(model, r, controlGrowth);
      const o = oddsModel ? predictOdds(oddsModel, r, catShare, controlGrowth) : 1;
      return { slug: r.slug, implied: v * o };
    });
    priced.sort((a, z) => z.implied - a.implied || (a.slug < z.slug ? -1 : 1));
    priced.forEach((pr, idx) => {
      const j = rankedRows.findIndex((r) => r.slug === pr.slug);
      rankLists[j].push(idx + 1);
      predLists[j].push(pr.implied);
    });
  }
  const coefMean = coefs[0].map((_, j) => mean(coefs.map((c) => c[j])));
  const coefSe = coefs[0].map((_, j) => stdev(coefs.map((c) => c[j])));
  // sign-hold: share of refits in which a coefficient keeps the sign of its mean
  const coefSignHold = coefs[0].map((_, j) =>
    coefs.filter((c) => Math.sign(c[j]) === Math.sign(coefMean[j])).length / coefs.length);
  const rankRange = rankLists.map((rl) => {
    const s = [...rl].sort((a, b) => a - b);
    return { lo: s[Math.floor(0.05 * (s.length - 1))], hi: s[Math.ceil(0.95 * (s.length - 1))] };
  });
  return { coefMean, coefSe, coefSignHold, rankRange, predLists };
}

// ------------------------------------------------------------- price one row
// The single pricing function. main.ts uses it to build the board; the
// dashboard uses the identical function (same file) to recompute the board
// in the browser for the integrity strip.
// `valueModel`: { beta, terms, cats, fams } (from fitValue, serialised).
// `oddsModel`: { beta, cols, means, sds, fams, terms } (from fitLogistic).
// `sigma`: LOO residual log-sigma for the ranges.
// Returns { valueIfLaunches, odds, implied, p25, p75, p10, p90 }.
export function priceRow(row, valueModel, oddsModel, sigma, catShare, controlGrowth) {
  const v = predictValue(valueModel, row, controlGrowth);
  const o = predictOdds(oddsModel, row, catShare, controlGrowth);
  const implied = v * o;
  const r = rangeFor(v * o, sigma);
  // NOTE: the printed P25-P75/P10-P90 range is the range on the IMPLIED
  // value, centred on implied, using the value-model residual sigma. The
  // odds are a point estimate; the range carries the value uncertainty.
  return {
    valueIfLaunches: v, odds: o, implied,
    p25: r.p25, p75: r.p75, p10: r.p10, p90: r.p90,
  };
}
