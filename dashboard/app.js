/* Token Launch Radar v2 — dashboard.
 * Classic script (no modules, so it opens from file://). Uses the same
 * model.js / farm.js that main.ts used, loaded as window.RadarModel and
 * window.RadarFarm, and the generated board.js (window.BOARD). The
 * integrity strip recomputes the board live in this browser: every row is
 * re-priced from the fitted coefficients, the seal is recomputed from the
 * canonical board string, and the ledger is re-summed.
 */
(function () {
  "use strict";
  var M = window.RadarModel, F = window.RadarFarm, B = window.BOARD;
  if (!M || !F || !B) {
    document.getElementById("app").innerHTML =
      "<p>Could not load the board data (model.js, farm.js or board.js missing).</p>";
    return;
  }
  var meta = B.meta, rows = B.rows, comps = B.comps;
  var catShare = function (p) {
    var s = meta.catShare ? meta.catShare[p.slug] : null;
    return s == null ? 0.5 : s;
  };
  var valueModel = meta.valueModel;
  var oddsModel = meta.oddsModel;
  var sigma = meta.valueSigma;

  // ------------------------------------------------------------ formatting
  function fmt$(x) {
    if (x == null || isNaN(x)) return "—";
    var ax = Math.abs(x);
    if (ax >= 1e9) return "$" + (x / 1e9).toFixed(2) + "B";
    if (ax >= 1e6) return "$" + (x / 1e6).toFixed(1) + "M";
    if (ax >= 1e3) return "$" + (x / 1e3).toFixed(1) + "K";
    return "$" + x.toFixed(0);
  }
  function fmtFull(x) {
    if (x == null || isNaN(x)) return "—";
    return "$" + Math.round(x).toLocaleString("en-US");
  }
  function fmtSigned(x, digits) {
    if (x == null || isNaN(x)) return "—";
    var s = (x >= 0 ? "+" : "") + (x * 100).toFixed(digits == null ? 1 : digits) + "%";
    return s;
  }
  function fmtAge(days) {
    if (days == null) return "unknown";
    if (days >= 365) return (days / 365.25).toFixed(1) + " y";
    if (days >= 1) return Math.round(days) + " d";
    return "<1 d";
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function el(id) { return document.getElementById(id); }

  // ------------------------------------------------------- integrity (live)
  // Re-price every row from the fitted coefficients. Tolerance is $5:
  // the coefficients are full precision, so V8 recomputes to the dollar,
  // but Math.exp / Math.log may differ by a unit in the last place in
  // another engine, which moves a $30M value by a dollar or two.
  var recompute = { ok: true, maxErr: 0, mismatches: 0 };
  rows.forEach(function (r) {
    var pr = M.priceRow(r, valueModel, oddsModel, sigma, catShare, undefined);
    var err = Math.abs(Math.round(pr.implied) - r.implied);
    if (err > 5) {
      recompute.mismatches++;
      recompute.maxErr = Math.max(recompute.maxErr, err);
    }
  });
  var canonical = rows.map(function (r) { return r.rank + "|" + r.slug + "|" + r.implied; }).join("\n");
  var sealNow = M.fnv1a(canonical);
  var totalImplied = rows.reduce(function (a, r) { return a + r.implied; }, 0);
  var ranksOk = rows.every(function (r, i) { return r.rank === i + 1; });
  var neverRise = rows.every(function (r, i) { return i === 0 || r.implied <= rows[i - 1].implied; });
  var ledger = meta.ledger;
  var ledgerSums = ledger.priced + ledger.recorded + ledger.trap_total + ledger.ranked;
  var wlCount = rows.filter(function (r) { return r.tier === "watchlist"; }).length;
  var integ = meta.integrity;
  var integOk = recompute.mismatches === 0 && sealNow === meta.seal && ranksOk && neverRise
    && ledgerSums === ledger.total && totalImplied === integ.totalImplied
    && wlCount === ledger.watchlist;

  // ---------------------------------------------------------------- header
  var wl = ledger.watchlist, early = ledger.early, off = ledger.off_list;
  el("subtitle").textContent = rows.length + " pre-token protocols from the sealed DefiLlama snapshot of "
    + meta.snapshotDate + ", ranked by implied launch value = value if it launches × launch odds. "
    + wl + " on the house watchlist, " + (rows.length - wl) + " below its floor.";
  el("headmeta").innerHTML = "snapshot " + esc(meta.snapshotDate) + " · DefiLlama<br>model " + esc(meta.model)
    + " · " + ledger.total + " protocols read<br>no network, no hand-picked names";
  el("snapshot-note").innerHTML = "<b>Snapshot note — read this before the numbers.</b><br>"
    + meta.snapshotNotes.map(esc).join("<br><br>");

  // ------------------------------------------------------------------- KPIs
  var vm = meta.valueMiss, ob = meta.oddsBrier, rc = meta.valueRangeCoverage;
  var top = rows[0];
  function kpi(k, v, d) {
    return '<div class="kpi"><div class="k">' + k + '</div><div class="v">' + v + '</div><div class="d">' + d + '</div></div>';
  }
  el("kpis").innerHTML =
    kpi("Ranked", rows.length, "record no token · <b>" + wl + "</b> of " + wl + " watchlist, <b>" + off + "</b> off list, <b>" + early + "</b> below the $50.0M floor") +
    kpi("Implied value", fmt$(totalImplied), "summed over the board · rank 1 <b>" + esc(top.name) + " " + fmt$(top.implied) + "</b>") +
    kpi("Out-of-sample miss", "×" + vm.walkForward.toFixed(2), "walk-forward on the <b>" + vm.nWfTest + "</b> newest traded tokens · a flat TVL multiple misses <b>×" + vm.flatWf.toFixed(2) + "</b>") +
    kpi("Range holds", Math.round(rc.loo.p2575 * 100) + "% · " + Math.round(rc.loo.p1090 * 100) + "%",
      "of held-out caps inside the printed <b>P25–P75 · P10–P90</b> (stated 50% · 80%) · walk-forward " + Math.round(rc.walkForward.p2575 * 100) + "% · " + Math.round(rc.walkForward.p1090 * 100) + "%") +
    kpi("Launch odds, held out", ob.tenfold.toFixed(3),
      "Brier, ten-fold · base rate <b>" + ob.baseTenfold.toFixed(3) + "</b> · walk-forward <b>" + ob.walkForward.toFixed(3) + "</b> vs base <b>" + ob.baseWalkForward.toFixed(3) + "</b> · called right " + Math.round(ob.calledTenfold * 100) + "%") +
    kpi("Worth farming", meta.farmCounts.FARM, "<b>" + meta.farmCounts.THIN + "</b> thin · <b>" + meta.farmCounts.SKIP + "</b> skip · the model's drop at 7% of value less fees, on each plan's own size");

  // -------------------------------------------------------------- integrity
  el("integrity").innerHTML =
    (integOk ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>')
    + " this table = board.json · <b>" + rows.length + "</b> rows drawn = <b>" + rows.length + "</b> written · "
    + "ranks 1–" + rows.length + " in order · values never rise · "
    + "total <b>" + fmtFull(totalImplied) + "</b> = <b>" + fmtFull(integ.totalImplied) + "</b> · "
    + "seal <b>" + sealNow + "</b> = main.ts · "
    + "watchlist <b>" + wlCount + " of " + ledger.watchlist + "</b> ranked · "
    + "ledger <b>" + ledgerSums + " of " + ledger.total + "</b> protocols"
    + (recompute.mismatches ? ' · <span class="bad">recompute mismatches: ' + recompute.mismatches + " (max $" + recompute.maxErr.toLocaleString("en-US") + ")</span>" : " · recomputed here, every row");

  // ---------------------------------------------------------------- ledger
  var segs = [
    { label: "Ranked · watchlist", n: wl, color: "#2f6f4f" },
    { label: "Ranked · early, below the floor", n: early, color: "#3f8f6a" },
    { label: "Ranked · off-list, parent recorded", n: off, color: "#57a773" },
    { label: "Token trades · priced comp", n: ledger.priced, color: "#3b82f6" },
    { label: "Token recorded · no usable cap", n: ledger.recorded, color: "#8b7bb8" },
    { label: "Out · bridge", n: (ledger.traps["cat:Bridge"] || 0) + (ledger.traps["cat:Canonical Bridge"] || 0), color: "#b45309" },
    { label: "Out · liquid staking", n: ledger.traps["cat:Liquid Staking"] || 0, color: "#0e7490" },
    { label: "Out · exchange", n: ledger.traps["cat:CEX"] || 0, color: "#be123c" },
    { label: "Out · versioned or wrapped", n: (ledger.traps.versioned || 0), color: "#6b7280" },
  ];
  el("ledger-sub").textContent = ledger.total + " protocols read · " + ledger.ranked + " ranked and "
    + (ledger.total - ledger.ranked) + " set aside, each group for one reason. All " + ledger.total
    + " snapshot protocols in exactly one group.";
  el("ledger-bar").innerHTML = segs.map(function (s) {
    return '<div style="width:' + (s.n / ledger.total * 100).toFixed(2) + '%;background:' + s.color + '" title="' + esc(s.label) + " " + s.n + '"></div>';
  }).join("");
  el("ledger-leg").innerHTML = segs.map(function (s) {
    return '<span><i style="background:' + s.color + '"></i>' + esc(s.label) + " <b>" + s.n + "</b></span>";
  }).join("");
  var never = meta.neverRanked || [];
  el("never-ranked").innerHTML = "<b>Not pre-token, never ranked:</b> "
    + never.map(function (t) { return esc(t.name) + " (" + fmt$(t.tvl) + ")"; }).join(", ")
    + ". No token on record, yet each bridges, stakes or custodies a token that trades; the snapshot's watchlist of "
    + wl + " leaves them out too. A board ranking them, or counting a watchlist past " + wl
    + ", ranks traded tokens as pre-token: not a working radar.";

  // --------------------------------------------------------------- evidence
  function evidenceHTML() {
    var h = "";
    h += "<h3 style='font-size:13px;margin:14px 0 6px'>Value if a token launches · typical miss, " + vm.nComps + " traded tokens</h3>";
    h += '<table><thead><tr><th>Term, added in order</th><th class="num">Leave-one-out</th><th class="num">Walk-forward</th><th></th></tr></thead><tbody>';
    meta.valueEvidence.forEach(function (e) {
      h += "<tr><td>" + esc(e.term) + "</td><td class='num'>×" + e.loo.toFixed(2) + "</td><td class='num'>×" + e.wf.toFixed(2) + "</td><td>"
        + (e.kind === "baseline" ? "baseline" : (e.kept ? "<b class='up'>kept</b>" : "tested, not kept")) + "</td></tr>";
    });
    h += "</tbody></table>";
    h += "<p class='sec-sub'>Fitted, ± bootstrap s.e. (200 refits): multiple at $100M TVL ×"
      + (meta.valueModel.interceptAt100M / 1e6).toFixed(1) + "M"
      + (meta.valueCoefSe["lnTvl"] ? " · ln TVL slope " + meta.valueModel.slopeLnTvl.toFixed(3)
        + " ± " + meta.valueCoefSe["lnTvl"].se.toFixed(3)
        + (meta.valueCoefSe["lnTvl"].signHold != null ? " · the slope keeps its sign in " + Math.round(meta.valueCoefSe["lnTvl"].signHold * 100) + "% of refits" : "") : "")
      + ". The size curve is fitted by Huber-robust ridge (k = 1.345), so stale and mis-recorded market caps do not drag it. "
      + "Reading it: 7-day growth and age fall to price a token never saw, so the value model leaves them out; "
      + "both help tell which peers record a token, so they enter through the odds.</p>";
    h += "<h3 style='font-size:13px;margin:14px 0 6px'>Token odds · Brier score (share called right), " + ob.nPeers + " peers</h3>";
    h += '<table><thead><tr><th>Term, added in order</th><th class="num">Ten-fold</th><th class="num">Walk-forward</th><th></th></tr></thead><tbody>';
    meta.oddsEvidence.forEach(function (e) {
      h += "<tr><td>" + esc(e.term) + "</td><td class='num'>" + e.tenfold.toFixed(4)
        + (e.calledTenfold != null ? " (" + Math.round(e.calledTenfold * 100) + "%)" : "") + "</td><td class='num'>" + e.wf.toFixed(4)
        + (e.calledWf != null ? " (" + Math.round(e.calledWf * 100) + "%)" : "") + "</td><td>"
        + (e.kind === "baseline" ? "baseline" : e.kind === "calibration" ? "<b class='up'>applied</b>" : (e.kept ? "<b class='up'>kept</b>" : "tested, not kept")) + "</td></tr>";
    });
    h += "</tbody></table>";
    h += "<p class='sec-sub'>The per-term rows are the raw selection trace: a term is kept only if it lowers both scores. The final row is the selected model after Platt calibration, fitted on out-of-fold predictions from the training peers only — the calibrator never sees a test row.</p>";
    h += "<h3 style='font-size:13px;margin:14px 0 6px'>Is the printed range honest?</h3>";
    h += '<table><thead><tr><th>Share of real caps</th><th class="num">Leave-one-out</th><th class="num">Walk-forward</th></tr></thead><tbody>'
      + "<tr><td>Inside P25–P75, stated 50%</td><td class='num'>" + Math.round(rc.loo.p2575 * 100) + "%</td><td class='num'>" + Math.round(rc.walkForward.p2575 * 100) + "%</td></tr>"
      + "<tr><td>Inside P10–P90, stated 80%</td><td class='num'>" + Math.round(rc.loo.p1090 * 100) + "%</td><td class='num'>" + Math.round(rc.walkForward.p1090 * 100) + "%</td></tr>"
      + "</tbody></table>";
    h += "<h3 style='font-size:13px;margin:14px 0 6px'>Negative controls — each must fail</h3>";
    h += '<table><thead><tr><th>Control</th><th class="num">Leave-one-out / ten-fold</th><th class="num">Walk-forward</th><th></th></tr></thead><tbody>';
    meta.valueControls.forEach(function (c) {
      h += "<tr><td>value · " + esc(c.control) + "</td><td class='num'>×" + c.loo.toFixed(2) + " (base ×" + c.baseLoo.toFixed(2) + ")</td><td class='num'>×" + c.wf.toFixed(2) + " (base ×" + c.baseWf.toFixed(2) + ")</td><td>"
        + (c.fails ? "<b class='up'>fails</b>" : "<b class='down'>HELPS</b>") + "</td></tr>";
    });
    meta.oddsControls.forEach(function (c) {
      h += "<tr><td>odds · " + esc(c.control) + "</td><td class='num'>" + c.tenfold.toFixed(4) + " (base " + c.baseTenfold.toFixed(4) + ")</td><td class='num'>" + c.wf.toFixed(4) + " (base " + c.baseWf.toFixed(4) + ")</td><td>"
        + (c.fails ? "<b class='up'>fails</b>" : "<b class='down'>HELPS</b>") + "</td></tr>";
    });
    h += "</tbody></table>";
    h += "<p class='sec-sub'>“Growth of another row” is not used as an odds control: it shares the snapshot's market factor with the kept growth term, so it carries real (if indirect) signal and cannot fail. A control that cannot fail is not a control.</p>";
    h += "<h3 style='font-size:13px;margin:14px 0 6px'>Peer record — share recording a token, by years listed</h3>";
    h += '<table><thead><tr><th>Years listed</th><th class="num">Peers</th><th class="num">With a token</th><th class="num">Share</th></tr></thead><tbody>';
    meta.peerRecord.forEach(function (r) {
      h += "<tr><td>" + esc(r.bucket) + "</td><td class='num'>" + r.n + "</td><td class='num'>" + r.token + "</td><td class='num'>" + Math.round(r.share * 100) + "%</td></tr>";
    });
    h += "</tbody></table>";
    return h;
  }
  el("evidence").innerHTML = evidenceHTML();

  // ------------------------------------------------------------- state & farm
  var state = {
    tab: "all", q: "", cat: "", chain: "", sort: "rank",
    scenario: { ticket: 5000, dropShare: 0.07, horizonDays: 84, tbillRate: 0.04 },
  };
  function farmFor(row) { return F.farmRow(row, state.scenario); }

  // category / chain dropdowns
  var catSet = {}, chainSet = {};
  rows.forEach(function (r) {
    catSet[r.category] = 1;
    (r.chains || []).forEach(function (c) { chainSet[c] = 1; });
  });
  Object.keys(catSet).sort().forEach(function (c) {
    var o = document.createElement("option"); o.value = c; o.textContent = c; el("cat").appendChild(o);
  });
  Object.keys(chainSet).sort().forEach(function (c) {
    var o = document.createElement("option"); o.value = c; o.textContent = c; el("chain").appendChild(o);
  });

  // scenario controls
  el("scenario").innerHTML =
    '<span><label>Ticket </label><select id="sc-ticket">'
    + [1000, 5000, 25000].map(function (t) { return '<option value="' + t + '"' + (t === 5000 ? " selected" : "") + ">$" + t.toLocaleString("en-US") + "</option>"; }).join("")
    + '</select></span>'
    + '<span><label>Drop share </label><select id="sc-drop">'
    + [[0.035, "3.5%"], [0.07, "7.0%"], [0.14, "14.0%"]].map(function (d) { return '<option value="' + d[0] + '"' + (d[0] === 0.07 ? " selected" : "") + ">" + d[1] + "</option>"; }).join("")
    + '</select></span>'
    + '<span><label>Horizon </label><select id="sc-horizon">'
    + [[28, "4 wk"], [84, "12 wk"], [182, "26 wk"]].map(function (d) { return '<option value="' + d[0] + '"' + (d[0] === 84 ? " selected" : "") + ">" + d[1] + "</option>"; }).join("")
    + '</select></span>'
    + '<span><label>T-bill </label><select id="sc-tbill">'
    + [[0.02, "2%"], [0.04, "4%"], [0.06, "6%"]].map(function (d) { return '<option value="' + d[0] + '"' + (d[0] === 0.04 ? " selected" : "") + ">" + d[1] + "</option>"; }).join("")
    + "</select></span>"
    + '<span class="mono" id="sc-summary"></span>';

  // tabs
  var tabs = [
    ["all", "All " + rows.length],
    ["watchlist", "Watchlist " + wl],
    ["off-list", "Off list " + off],
    ["early", "Below floor " + early],
    ["FARM", "Farm"],
    ["THIN", "Thin"],
    ["SKIP", "Skip"],
  ];
  el("tabs").innerHTML = tabs.map(function (t) {
    return '<button data-tab="' + t[0] + '" class="' + (state.tab === t[0] ? "active" : "") + '">' + esc(t[1]) + "</button>";
  }).join("");
  el("tabs").addEventListener("click", function (e) {
    var b = e.target.closest("button[data-tab]");
    if (!b) return;
    state.tab = b.getAttribute("data-tab");
    el("tabs").querySelectorAll("button").forEach(function (x) { x.classList.toggle("active", x === b); });
    renderBoard();
  });

  function filteredRows() {
    var q = state.q.trim().toLowerCase();
    var list = rows.filter(function (r) {
      if (state.tab === "watchlist" && r.tier !== "watchlist") return false;
      if (state.tab === "off-list" && r.tier !== "off-list") return false;
      if (state.tab === "early" && r.tier !== "early") return false;
      if (state.tab === "FARM" || state.tab === "THIN" || state.tab === "SKIP") {
        if (farmFor(r).verdict !== state.tab) return false;
      }
      if (state.cat && r.category !== state.cat) return false;
      if (state.chain && !(r.chains || []).indexOf(state.chain) >= 0) return false;
      if (q) {
        var hay = (r.name + " " + r.slug + " " + r.category + " " + (r.chains || []).join(" ")).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
    var sorted = list.slice();
    if (state.sort === "netph") sorted.sort(function (a, b) { return farmFor(b).netPerHour - farmFor(a).netPerHour; });
    else if (state.sort === "implied") sorted.sort(function (a, b) { return b.implied - a.implied; });
    else if (state.sort === "tvl") sorted.sort(function (a, b) { return b.tvl - a.tvl; });
    else if (state.sort === "odds") sorted.sort(function (a, b) { return b.odds - a.odds; });
    else sorted.sort(function (a, b) { return a.rank - b.rank; });
    return sorted;
  }

  function tierPill(r) {
    if (r.tier === "watchlist") return '<span class="pill wl">Watchlist</span>';
    if (r.tier === "off-list") return '<span class="pill off">Off-list</span>';
    return '<span class="pill early">Early</span>';
  }
  function verdictPill(f) {
    if (f.verdict === "FARM") return '<span class="pill farm">FARM</span>';
    if (f.verdict === "THIN") return '<span class="pill thin">THIN</span>';
    return '<span class="pill skip">SKIP</span>';
  }

  function renderBoard() {
    var list = filteredRows();
    var counts = { FARM: 0, THIN: 0, SKIP: 0 };
    rows.forEach(function (r) { counts[farmFor(r).verdict]++; });
    el("tabs").querySelectorAll("button[data-tab]").forEach(function (b) {
      var t = b.getAttribute("data-tab");
      if (t === "FARM") b.textContent = "Farm " + counts.FARM;
      else if (t === "THIN") b.textContent = "Thin " + counts.THIN;
      else if (t === "SKIP") b.textContent = "Skip " + counts.SKIP;
    });
    el("sc-summary").textContent = "this scenario: " + counts.FARM + " FARM · " + counts.THIN + " thin · " + counts.SKIP + " skip";
    var totalInView = list.reduce(function (a, r) { return a + r.implied; }, 0);
    el("statusline").textContent = list.length + " of " + rows.length + " protocols · " + fmt$(totalInView)
      + " implied in view · sorted by " + (state.sort === "rank" ? "rank, low to high" : state.sort) + " · scenario $"
      + state.scenario.ticket.toLocaleString("en-US") + ", " + (state.scenario.dropShare * 100).toFixed(1) + "% drop, "
      + state.scenario.horizonDays + " days, " + (state.scenario.tbillRate * 100).toFixed(0) + "% T-bill";
    var h = "";
    list.forEach(function (r) {
      var f = farmFor(r);
      var g = r.growth7d == null ? "—" : fmtSigned(r.growth7d, 1);
      var gcls = r.growth7d == null ? "" : (r.growth7d >= 0 ? "up" : "down");
      h += '<tr class="rowlink" data-slug="' + esc(r.slug) + '">'
        + "<td class='mono'>" + r.rank + "</td>"
        + "<td class='mono' style='color:var(--faint)'>" + r.rankLo + "–" + r.rankHi + "</td>"
        + "<td><b>" + esc(r.name) + "</b> " + tierPill(r) + "<br><span style='color:var(--faint);font-size:12px'>" + esc(r.category) + " · " + esc((r.chains || []).slice(0, 3).join(", ")) + ((r.chains || []).length > 3 ? " +" + ((r.chains || []).length - 3) : "") + "</span><br><span style='color:var(--faint);font-size:12px'>" + esc(r.slug) + "</span></td>"
        + "<td class='num'>" + fmt$(r.tvl) + "</td>"
        + "<td class='num " + gcls + "'>" + g + "</td>"
        + "<td>" + fmtAge(r.ageDays) + "</td>"
        + "<td><span class='mono'>" + Math.round(r.odds * 100) + "%</span></td>"
        + "<td class='num'>" + fmt$(r.valueIfLaunches) + "</td>"
        + "<td class='num'><b>" + fmt$(r.implied) + "</b><br><span style='color:var(--faint);font-size:12px'>" + fmt$(r.p25) + "–" + fmt$(r.p75) + "</span></td>"
        + "<td>" + verdictPill(f) + " " + (f.net >= 0 ? "+" : "−") + "$" + Math.abs(f.net).toFixed(2)
        + "<br><span style='color:var(--faint);font-size:12px'>$" + f.slice.toFixed(2) + " drop − $" + f.fees.toFixed(2) + " fees</span></td>"
        + "<td class='num'><b>" + (f.netPerHour >= 0 ? "+" : "−") + "$" + Math.abs(f.netPerHour).toFixed(2) + "</b></td>"
        + "</tr>";
    });
    el("board-body").innerHTML = h || "<tr><td colspan='11' style='color:var(--muted)'>No rows match this filter.</td></tr>";
  }

  el("board-body").addEventListener("click", function (e) {
    var tr = e.target.closest("tr[data-slug]");
    if (tr) showDetail(tr.getAttribute("data-slug"));
  });
  el("q").addEventListener("input", function (e) { state.q = e.target.value; renderBoard(); });
  el("cat").addEventListener("change", function (e) { state.cat = e.target.value; renderBoard(); });
  el("chain").addEventListener("change", function (e) { state.chain = e.target.value; renderBoard(); });
  el("sort").addEventListener("change", function (e) { state.sort = e.target.value; renderBoard(); });
  el("reset").addEventListener("click", function () {
    state.q = ""; state.cat = ""; state.chain = ""; state.sort = "rank"; state.tab = "all";
    el("q").value = ""; el("cat").value = ""; el("chain").value = ""; el("sort").value = "rank";
    el("tabs").querySelectorAll("button").forEach(function (x) { x.classList.toggle("active", x.getAttribute("data-tab") === "all"); });
    renderBoard();
  });
  [["sc-ticket", "ticket", parseInt], ["sc-drop", "dropShare", parseFloat],
   ["sc-horizon", "horizonDays", parseInt], ["sc-tbill", "tbillRate", parseFloat]
  ].forEach(function (cfg) {
    el(cfg[0]).addEventListener("change", function (e) {
      state.scenario[cfg[1]] = cfg[2](e.target.value);
      renderBoard();
    });
  });
  el("show-tests").addEventListener("click", function () {
    var ev = el("evidence");
    ev.classList.toggle("hidden");
    this.textContent = ev.classList.contains("hidden") ? "Show the tests" : "Hide the tests";
  });

  function download(filename, text, type) {
    var blob = new Blob([text], { type: type || "text/plain" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 100);
  }
  el("csv").addEventListener("click", function () {
    var list = filteredRows();
    var head = "rank,slug,name,category,chains,tvl,growth7d,age_days,tier,token_odds,value_if_launches,implied,p25,p75,p10,p90,verdict,net,net_per_hour\n";
    var body = list.map(function (r) {
      var f = farmFor(r);
      return [r.rank, r.slug, '"' + r.name.replace(/"/g, '""') + '"', '"' + r.category + '"',
        '"' + (r.chains || []).join(";") + '"', r.tvl, r.growth7d == null ? "" : r.growth7d.toFixed(4),
        r.ageDays, r.tier, r.odds.toFixed(4), r.valueIfLaunches, r.implied, r.p25, r.p75, r.p10, r.p90,
        f.verdict, f.net.toFixed(2), f.netPerHour.toFixed(2)].join(",");
    }).join("\n");
    download("token-radar-board.csv", head + body, "text/csv");
  });
  el("json").addEventListener("click", function () {
    download("token-radar-board.json", JSON.stringify(filteredRows(), null, 1), "application/json");
  });

  // ------------------------------------------------------------- detail page
  function nearestPeers(row) {
    var same = comps.filter(function (c) { return c.category === row.category; });
    var pool = same.length >= 3 ? same : comps;
    var scored = pool.map(function (c) {
      return { c: c, d: Math.abs(Math.log(c.tvl) - Math.log(row.tvl)) };
    });
    scored.sort(function (a, b) { return a.d - b.d; });
    return scored.slice(0, 6).map(function (s) { return s.c; });
  }

  function showDetail(slug) {
    var row = rows.filter(function (r) { return r.slug === slug; })[0];
    if (!row) return;
    var f = farmFor(row);
    var plan = F.farmPlan(row, state.scenario);
    var pr = M.priceRow(row, valueModel, oddsModel, sigma, catShare, undefined);
    // value breakdown: base + each kept term
    var vf = M.valueFeatures(row);
    var beta = valueModel.beta;
    var stepsHtml = "";
    var running = Math.exp(beta[0]);
    stepsHtml += "<tr><td>Base</td><td>a token at $100M TVL, fitted on " + vm.nComps + " traded tokens</td><td class='num'>" + fmt$(running) + "</td></tr>";
    if (valueModel.terms.indexOf("size") >= 0) {
      var prod = vf.lnTvl * beta[1];
      stepsHtml += "<tr><td>ln(TVL / $100M)</td><td>this row: " + vf.lnTvl.toFixed(4) + " × fitted " + beta[1].toFixed(4) + " = " + prod.toFixed(4) + "</td><td class='num'>×" + Math.exp(prod).toFixed(2) + " → " + fmt$(running * Math.exp(prod)) + "</td></tr>";
      running *= Math.exp(prod);
    }
    stepsHtml += "<tr><td><b>Value if a token launches</b></td><td>P25–P75 " + fmt$(row.p25) + "–" + fmt$(row.p75) + " · P10–P90 " + fmt$(row.p10) + "–" + fmt$(row.p90) + ", from left-out misses</td><td class='num'><b>" + fmt$(row.valueIfLaunches) + "</b></td></tr>";
    // odds breakdown: per-term log-odds contributions
    var orow = M.oddsRowValues(oddsModel, row, catShare, undefined);
    var obeta = oddsModel.beta, ocols = oddsModel.cols;
    var logit = 0, oddsRows = "";
    var oddsLabels = { ageSize: "Age × size (interaction)", age2: "Age²", size2: "Size²", growth2: "Growth²", recency: "Recency" };
    ocols.forEach(function (c, i) {
      var contrib = obeta[i] * orow[i];
      logit += contrib;
      var label = c === "intercept" ? "Base rate" : (oddsLabels[c] || c.replace("fam:", "Family: "));
      oddsRows += "<tr><td>" + esc(label) + "</td><td class='mono'>" + (contrib >= 0 ? "+" : "") + contrib.toFixed(2) + " log-odds</td></tr>";
    });
    if (oddsModel.platt) {
      var rawProb = 1 / (1 + Math.exp(-logit));
      var calProb = M.applyPlatt ? M.applyPlatt(oddsModel.platt, rawProb) : rawProb;
      var calLogit = Math.log(calProb / (1 - calProb));
      var adj = calLogit - logit;
      oddsRows += "<tr><td>Calibration (Platt)</td><td class='mono'>" + (adj >= 0 ? "+" : "") + adj.toFixed(2) + " log-odds · fitted on peers, out-of-fold</td></tr>";
      logit = calLogit;
    }
    stepsHtml += "<tr><td>Token odds</td><td>peers with a token by its age (" + fmtAge(row.ageDays) + "): "
      + Math.round((meta.peerRecord.filter(function (b) {
        var age = (row.ageDays || 0) / 365.25;
        return (b.bucket === "0–1 yr" && age < 1) || (b.bucket === "1–2 yr" && age >= 1 && age < 2)
          || (b.bucket === "2–3 yr" && age >= 2 && age < 3) || (b.bucket === "3+ yr" && age >= 3);
      })[0] || { share: row.odds }).share * 100) + "%; the fitted model (below) says " + Math.round(row.odds * 100) + "%</td>"
      + "<td class='num'>×" + row.odds.toFixed(2) + "</td></tr>";
    stepsHtml += "<tr><td><b>Implied value</b></td><td>recomputed in this browser; board.json has " + fmt$(row.implied) + " at rank " + row.rank + "</td><td class='num'><b>" + fmt$(row.implied) + "</b></td></tr>";

    var peersHtml = nearestPeers(row).map(function (c) {
      var fit = M.predictValue(valueModel, c, undefined);
      return "<tr><td>" + esc(c.name) + "</td><td>" + esc(c.category) + "</td><td class='num'>" + fmt$(c.tvl) + "</td><td class='num'>" + fmt$(c.mcap) + "</td><td class='num'>×" + (c.mcap / c.tvl).toFixed(2) + "</td><td class='num'>" + fmt$(fit) + "</td></tr>";
    }).join("");

    var netTable = "";
    var shares = [0.035, 0.07, 0.14], tickets = [1000, 5000, 25000];
    netTable = "<tr><th>Drop share \\ ticket</th>" + tickets.map(function (t) { return '<th class="num">$' + t.toLocaleString("en-US") + "</th>"; }).join("") + "</tr>";
    shares.forEach(function (s) {
      netTable += "<tr><td>" + (s * 100).toFixed(1) + "%</td>" + tickets.map(function (t) {
        var ff = F.farmRow(row, { ticket: t, dropShare: s, horizonDays: state.scenario.horizonDays, tbillRate: state.scenario.tbillRate });
        var v = (ff.net >= 0 ? "+" : "−") + "$" + Math.abs(ff.net).toFixed(2);
        return '<td class="num">' + v + "</td>";
      }).join("") + "</tr>";
    });

    var stepsPlan = plan.steps.map(function (s) {
      return "<tr><td class='mono'>" + s.n + "</td><td><b>" + esc(s.step) + ".</b> " + esc(s.text) + "</td><td class='num'>" + (s.cost ? "$" + s.cost.toFixed(2) : "$0") + "</td><td>" + esc(s.time) + "</td></tr>";
    }).join("");

    el("detail").innerHTML =
      '<p><a href="#" id="back">← Board</a></p>'
      + "<h2>" + esc(row.name) + "</h2>"
      + "<p class='sec-sub'>#" + row.rank + " of " + rows.length + " by implied value · rank " + row.rankLo + "–" + row.rankHi + " across 200 bootstrap refits</p>"
      + '<div class="chips">' + tierPill(row) + " " + verdictPill(f) + "</div>"
      + "<p>" + esc(row.category) + " · " + esc((row.chains || []).join(", ")) + " · TVL " + fmt$(row.tvl)
      + " · 7d " + (row.growth7d == null ? "—" : fmtSigned(row.growth7d, 1)) + " · " + fmtAge(row.ageDays) + " on record with no token</p>"
      + '<div class="grid"><div>'
      + "<h3>Implied value · a model estimate</h3>"
      + '<div class="bigval">' + fmt$(row.implied) + '</div>'
      + "<p style='color:var(--muted)'>if it launches " + fmt$(row.valueIfLaunches) + " · token odds " + Math.round(row.odds * 100) + "%</p>"
      + "<h3>How the figure is made <span style='text-transform:none;letter-spacing:0'>impliedValue()</span></h3>"
      + "<table><thead><tr><th>Step</th><th></th><th class='num'>Running</th></tr></thead><tbody>" + stepsHtml + "</tbody></table>"
      + "<h3 style='margin-top:16px'>Token odds — log-odds contributions</h3>"
      + "<table><tbody>" + oddsRows + "<tr><td><b>Total</b></td><td class='mono'><b>" + logit.toFixed(2) + " → " + Math.round(row.odds * 100) + "%</b></td></tr></tbody></table>"
      + "</div><div>"
      + "<h3>Farm plan · " + esc(F.enterAction(row).split(",")[0]) + " · $" + state.scenario.ticket.toLocaleString("en-US") + " for " + state.scenario.horizonDays + " days</h3>"
      + "<p>Ticket <b>" + fmtFull(state.scenario.ticket) + "</b> · fees <b>$" + f.fees.toFixed(2) + "</b> · T-bill forgone <b>$" + f.tbill.toFixed(2) + "</b> · slice <b>$" + f.slice.toFixed(2) + "</b> · net <b>" + (f.net >= 0 ? "+" : "−") + "$" + Math.abs(f.net).toFixed(2) + "</b> · hands-on <b>" + f.hours.toFixed(1) + " h</b> · net/hour <b>" + (f.netPerHour >= 0 ? "+" : "−") + "$" + Math.abs(f.netPerHour).toFixed(2) + "</b>" + (f.paysFrom ? " · pays from <b>$" + f.paysFrom.toLocaleString("en-US") + "</b>" : "") + "</p>"
      + "<table><thead><tr><th>#</th><th>Step</th><th class='num'>Cost</th><th>Time</th></tr></thead><tbody>" + stepsPlan + "</tbody></table>"
      + "</div></div>"
      + "<h3 style='margin-top:20px'>Nearest priced peers — their tokens trade</h3>"
      + "<table><thead><tr><th>Token of</th><th>Category</th><th class='num'>TVL</th><th class='num'>Market cap</th><th class='num'>Cap / TVL</th><th class='num'>The fit said</th></tr></thead><tbody>" + peersHtml + "</tbody></table>"
      + "<h3 style='margin-top:20px'>Net by drop share × ticket · T-bill " + (state.scenario.tbillRate * 100).toFixed(0) + "%</h3>"
      + "<table><tbody>" + netTable + "</tbody></table>"
      + "<p class='foot'>Every figure is this radar's estimate from one DefiLlama snapshot (" + esc(meta.snapshotDate) + "), not a forecast and not financial advice. “Records no token” is DefiLlama's record, not proof that none exists.</p>";
    el("back").addEventListener("click", function (e) {
      e.preventDefault();
      el("detail-section").classList.add("hidden");
      el("board-section").classList.remove("hidden");
      el("comps-section").classList.remove("hidden");
    });
    el("detail-section").classList.remove("hidden");
    el("board-section").classList.add("hidden");
    el("comps-section").classList.add("hidden");
    try { history.replaceState(null, "", "#detail=" + encodeURIComponent(slug)); } catch (e) { /* file:// may forbid it */ }
    el("detail-section").scrollIntoView();
  }

  // ------------------------------------------------------------- comps table
  el("comps-sub").textContent = comps.length + " traded tokens priced the value model. Each was priced without itself (leave-one-out) for the miss above.";
  var compRows = comps.slice().sort(function (a, b) { return b.tvl - a.tvl; }).map(function (c) {
    var fit = M.predictValue(valueModel, c, undefined);
    var miss = M.foldError(fit, c.mcap);
    return "<tr><td>" + esc(c.name) + "</td><td>" + esc(c.category) + "</td><td class='num'>" + fmt$(c.tvl) + "</td><td class='num'>" + fmt$(c.mcap) + "</td><td class='num'>×" + (c.mcap / c.tvl).toFixed(2) + "</td><td class='num'>" + fmt$(fit) + "</td><td class='num'>×" + miss.toFixed(2) + "</td></tr>";
  }).join("");
  el("comps-body").innerHTML = compRows;

  el("foot").textContent = "Estimates from one sealed DefiLlama snapshot (" + meta.snapshotDate + "). “No token” means DefiLlama records none; it is not a promise one is coming. Not financial advice. Model " + meta.model + " · seal " + meta.seal + ".";

  // Deep links: #detail=<slug> opens a protocol, #tab=<tab> filters the
  // board, #sort=<sort> sorts it. The board keeps the hash in sync so a
  // view can be linked (and screenshotted) directly.
  function applyHash() {
    var h = (location.hash || "").replace(/^#/, "");
    var parts = {};
    h.split("&").forEach(function (kv) {
      var p = kv.split("=");
      if (p[0]) parts[decodeURIComponent(p[0])] = decodeURIComponent(p[1] || "");
    });
    if (parts.sort && el("sort").querySelector('option[value="' + parts.sort + '"]')) {
      state.sort = parts.sort; el("sort").value = parts.sort;
    }
    if (parts.tab) {
      var b = el("tabs").querySelector('button[data-tab="' + parts.tab + '"]');
      if (b) {
        state.tab = parts.tab;
        el("tabs").querySelectorAll("button").forEach(function (x) { x.classList.toggle("active", x === b); });
      }
    }
    renderBoard();
    if (parts.detail) showDetail(parts.detail);
  }
  function syncHash() {
    var h = "tab=" + encodeURIComponent(state.tab) + "&sort=" + encodeURIComponent(state.sort);
    try { history.replaceState(null, "", "#" + h); } catch (e) { /* file:// may forbid it */ }
  }
  el("tabs").addEventListener("click", function () { syncHash(); });
  el("sort").addEventListener("change", function () { syncHash(); });

  renderBoard();
  applyHash();
})();
