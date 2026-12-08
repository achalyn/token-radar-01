/* Token Launch Radar v2 — farm economics.
 * Pure JavaScript, no dependencies. Same file runs in Node (main.ts) and in
 * the browser (dashboard), so a scenario change recomputes identically.
 *
 * Modelled drop: the depositor's slice of a future drop.
 *   slice = implied value x drop share x ticket / (TVL + ticket)
 * (the ticket's share of the protocol's deposits, times the share of the
 * implied value paid to depositors).
 * Fees: fund + approve/deposit + claim + withdraw/revoke, from the plan
 * steps. T-bill forgone: ticket x rate x horizon / 365.
 * Net = slice - fees - T-bill forgone. Net/hour = net / hands-on hours.
 * Verdict: FARM if net > 0 AND net/hour >= $25; THIN if net > 0;
 * SKIP if net <= 0. "Pays from" is the smallest $250-step ticket at which
 * the farm clears $25 an hour.
 */

export const DEFAULT_SCENARIO = {
  ticket: 5000, dropShare: 0.07, horizonDays: 84, tbillRate: 0.04,
};
export const TICKETS = [1000, 5000, 25000];
export const DROP_SHARES = [0.035, 0.07, 0.14];
export const HORIZONS = [28, 84, 182]; // days: 4 wk, 12 wk, 26 wk
export const TBILL_RATES = [0.02, 0.04, 0.06];

export function fundCost(row) {
  const chains = Math.max(row.chainCount || 1, 1);
  return 1.25 + 0.25 * Math.min(chains - 1, 2);
}
export function feeTotal(row) {
  // fund + enter (approve + deposit) + claim + exit (withdraw + revoke)
  return fundCost(row) + 0.5 + 0.25 + 0.5;
}
export function tbillForgone(ticket, rate, horizonDays) {
  return ticket * rate * horizonDays / 365;
}
export function sliceOf(implied, dropShare, ticket, tvl) {
  return implied * dropShare * ticket / (tvl + ticket);
}
export function hoursFor(horizonDays) {
  const weeks = horizonDays / 7;
  // setup 10 + verify 15 + fund 10 + enter 15 + stop 5 + claim 10 + exit 10
  // minutes, plus 5 min a week of upkeep.
  return (75 + 5 * weeks) / 60;
}

export function farmRow(row, scenario) {
  const { ticket, dropShare, horizonDays, tbillRate } = scenario;
  const slice = sliceOf(row.implied, dropShare, ticket, row.tvl);
  const fees = feeTotal(row);
  const tbill = tbillForgone(ticket, tbillRate, horizonDays);
  const net = slice - fees - tbill;
  const hours = hoursFor(horizonDays);
  const netPerHour = net / hours;
  let verdict = "SKIP";
  if (net > 0 && netPerHour >= 25) verdict = "FARM";
  else if (net > 0) verdict = "THIN";
  // Pays from: smallest $250-step ticket clearing $25/hour with net > 0.
  let paysFrom = null;
  for (let t = 250; t <= 25000; t += 250) {
    const s = sliceOf(row.implied, dropShare, t, row.tvl);
    const n = s - feeTotal(row) - tbillForgone(t, tbillRate, horizonDays);
    if (n > 0 && n / hours >= 25) { paysFrom = t; break; }
  }
  return { slice, fees, tbill, net, hours, netPerHour, verdict, paysFrom };
}

// The enter step, by category. Everything else in the plan is generic.
export function enterAction(row) {
  const cat = row.category || "";
  const lending = ["Lending", "CDP", "CDP Manager", "Basis Trading",
    "Uncollateralized Lending", "NFT Lending", "Leveraged Farming"];
  if (lending.includes(cat)) {
    return "supply a blue-chip asset and borrow no more than 25% against it, starting with a $100 test";
  }
  if (cat === "Dexs" || cat === "Liquidity Manager") {
    return "add liquidity to the deepest pool, in equal halves, and keep the position in range";
  }
  if (cat === "Yield" || cat === "Yield Aggregator" || cat === "Farm" || cat === "Token Locker") {
    return "deposit into the highest-TVL vault and let it compound";
  }
  if (cat === "RWA" || cat === "Dual-Token Stablecoin" || cat === "Stablecoin Wrapper"
    || cat === "Stablecoin Issuer" || cat === "Reserve Currency") {
    return "buy into the tokenised treasury vault and hold the receipt token";
  }
  if (cat === "Risk Curators" || cat === "Onchain Capital Allocator"
    || cat === "Collateral Markets" || cat === "Collateral Management") {
    return "deposit into the curated vault and read the curator's allocation first";
  }
  if (cat === "Liquid Staking" || cat === "Liquid Restaking" || cat === "Restaking"
    || cat === "Staking Pool" || cat === "Anchor BTC" || cat === "Decentralized BTC"
    || cat === "Restaked BTC") {
    return "stake the base asset and hold the receipt token";
  }
  if (cat === "Derivatives" || cat === "Options" || cat === "Options Vault"
    || cat === "Synthetics" || cat === "Interest Rate Derivatives"
    || cat === "Prediction Market") {
    return "open a small hedged position and keep it delta-neutral";
  }
  return "deposit into the protocol's main vault, starting with a $100 test";
}

export function primaryChain(row) {
  const chains = row.chains || [];
  return chains.length ? chains[0] : "its chain";
}

// A costed, timed 9-step farm plan for one row under a scenario.
// Costs and times are the same numbers farmRow uses, so the plan's budget
// line always equals the board's net.
export function farmPlan(row, scenario) {
  const f = farmRow(row, scenario);
  const weeks = scenario.horizonDays / 7;
  const stopTvl = Math.round(row.tvl * 0.7);
  const chain = primaryChain(row);
  const nChains = Math.max(row.chainCount || 1, 1);
  const steps = [
    { n: 1, step: "Setup", text: `make a fresh wallet on ${chain} used for this farm only, and keep its seed phrase on paper.`, cost: 0, time: "10 min" },
    { n: 2, step: "Verify", text: `open ${row.name} from its DefiLlama listing, never from an ad or a reply; check its contracts and audits, that it still records no token, and whether it shows points.`, cost: 0, time: "15 min" },
    { n: 3, step: "Fund", text: `send $${scenario.ticket.toLocaleString("en-US")} of stablecoin and gas money to ${chain}, the cheapest of its ${nChains} chain${nChains > 1 ? "s" : ""} (about $0.25 a transaction).`, cost: fundCost(row), time: "10 min" },
    { n: 4, step: "Enter", text: `${enterAction(row)}.`, cost: 0.5, time: "15 min" },
    { n: 5, step: "Upkeep", text: `check the position and repay if the health factor passes 35%; programmes tend to score time held and active weeks.`, cost: 0, time: `5 min a week for ${weeks} weeks` },
    { n: 6, step: "Stop rule", text: `leave early if the health factor nears 1.5, if TVL falls under $${stopTvl.toLocaleString("en-US")} (−30% from $${Math.round(row.tvl).toLocaleString("en-US")}), or if a token is announced with nothing for depositors.`, cost: 0, time: "5 min" },
    { n: 7, step: "Claim", text: `if a token launches, claim only on ${row.name}'s own site and never pay to claim; at the implied $${Math.round(row.implied).toLocaleString("en-US")} this ticket's slice is about $${Math.round(f.slice).toLocaleString("en-US")}.`, cost: 0.25, time: "10 min" },
    { n: 8, step: "Exit", text: `after ${scenario.horizonDays} days or at the claim, withdraw, revoke the approvals and send the funds back.`, cost: 0.5, time: "10 min" },
    { n: 9, step: "Budget", text: `slice $${f.slice.toFixed(2)} − fees $${f.fees.toFixed(2)} − T-bill forgone $${f.tbill.toFixed(2)} = net $${f.net.toFixed(2)} for ${f.hours.toFixed(1)} h of work, $${f.netPerHour.toFixed(2)} an hour. ${f.verdict}.` + (f.paysFrom ? ` Pays from a $${f.paysFrom.toLocaleString("en-US")} ticket.` : ""), cost: 0, time: "" },
  ];
  return { ...f, steps, weeks };
}
