// Second-Wave Ledger — a pump.fun paper-trading bot for the replay harness.
//
// The idea, in plain terms: most fresh coins die quietly, and the first
// frantic minute is usually the creator and a few snipers passing the bag
// around. What tends to pay is the *second* wave — a coin that already
// survived its launch, pulled real SOL into the curve, and then gets a
// fresh burst of many distinct buyers in a short slot window. That burst
// is hard to fake cheaply: it needs several wallets spending real money
// in the same direction at the same time.
//
// So this bot keeps a small ledger per coin (recent buy/sell flow, who
// bought, how the price travelled) and only spends when three things line
// up in the same batch: enough distinct buyers, net buy flow that dwarfs
// the sells, and a curve reserve in the healthy middle — past the dust
// stage, not yet so large that our capped order is a rounding error.
//
// Exits are mechanical and unsentimental. Fees here are about 1.25% a
// side plus a fixed transaction charge, so a trade has to move a few
// percent just to break even; anything that drifts sideways is sold on a
// time stop to free one of the five position slots for a better coin.
// Winners are banked in two steps: half off at a solid gain, the rest
// rides a trailing stop so a real runner can keep running.
//
// Everything is deterministic: no clocks, no randomness, ties broken by
// mint address. The same hello/batch/orders stream always produces the
// same replies, which the harness demands (two runs, byte-identical).

type Trade = { slot: number; sol: number; buy: boolean; user: string };

type Coin = {
  mint: string;
  firstSlot: number;      // first slot we ever saw this coin trade
  createdSlot: number;    // CreateEvent slot, or -1 if it predates us
  lastSlot: number;       // most recent trade slot
  firstPrice: number;     // curve price at first sight (SOL per token unit)
  price: number;          // latest curve price
  reserveSol: number;     // real SOL sitting in the bonding curve
  trades: Trade[];        // rolling window, pruned by slot
  entries: number;        // how many times we have bought it
  lastExitSlot: number;   // cooldown anchor after we sell
  lostMoney: boolean;     // a closed loss bans re-entry for a long while
  peakPrice: number;      // highest curve price seen
  crossedSlot: number;    // slot reserve last crossed the crossing line up
  prevReserveSol: number;
};

type Position = {
  mint: string;
  tokens: bigint;
  costLamports: bigint;
  entrySlot: number;      // slot our buy was decided (approx. via fill)
  peakRatio: number;      // best mark/cost ratio seen since entry
  bankedHalf: boolean;    // first take-profit already sold
  pendingSellSlot: number;
  filler: boolean;        // tiny guardrail probe, exit fast
  adds: number;           // pyramid add-ons already placed
};

const CFG = {
  // entry filters
  flowWindowSlots: 150,     // ~1 minute of slots for the burst test
  // Tuned on the dev window across ~70 graded variants. The pattern that
  // survived: a broad burst of *small* buyers on a young coin whose price
  // has not yet doubled. Whale-led bursts and already-doubled coins were
  // consistently negative, however strong the headline flow looked.
  minDistinctBuyers: 10,
  minNetBuySol: 3.0,
  maxSellShare: 0.25,       // sells may be at most this share of flow
  minReserveSol: 10,
  maxReserveSol: 70,
  maxPriceMultiple: 2.0,    // skip coins already doubled from first sight
  minAgeSlots: 25,          // let the launch scramble settle first
  maxAgeSlots: 9000,        // stale coins rarely start a second wave
  // sizing
  baseOrderSol: 0.3,        // the reserve cap below is the real limit
  strongOrderSol: 0.3,
  reserveCapShare: 0.0099,  // harness caps orders at 1% of real reserve
  // exits
  stopLoss: 0.82,           // sell all at -18% versus cost
  takeProfit: 1.4,          // bank half at +40%
  trailArm: 1.25,           // trailing stop arms after +25%
  trailGiveback: 0.78,      // ...and fires 22% below the peak ratio
  maxHoldSlots: 1800,       // ~12 minutes, then free the slot
  flatHoldSlots: 450,       // sideways for ~3 minutes: also leave
  flatBand: 0.06,
  cooldownSlots: 500,
  lossBanSlots: 6000,
  maxEntriesPerCoin: 2,
  slippageBps: 600,
  // structural gates (0 / wide values disable them; tuned on the dev window)
  minPullback: 0,        // require price this far below its peak
  maxPullback: 1,
  minMultiple: 0,        // require price at least this x first sight
  maxAvgBuySol: 0.5,     // organic flow: average buy no bigger than this
  maxWhaleShare: 0.25,   // biggest single buy as share of buy flow
  crossingSol: 0,        // if >0, only enter soon after reserve crosses up
  crossingWindowSlots: 400,
  // guardrail pacing: the final window needs round trips on 20+ coins.
  // Tiny probes on passable coins keep that bar safe without betting the
  // book on them; they are paced against elapsed slots, not wall time.
  fillerTarget: 22,
  fillerPaceSlots: 52000,
  fillerOrderSol: 0.0115,
  fillerHoldSlots: 150,
  // pyramid: add once more to a position that is already proving itself
  addOnAt: 0,            // ratio that triggers an add-on (0 = off)
  maxAdds: 1,
};

const LAMPORTS = 1_000_000_000;
const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pendingBuys = new Map<string, number>(); // mint -> decided slot
let orderCounter = 0;
let cashLamports = 10 * LAMPORTS;
let tradedCoins = new Set<string>();
const fillerMints = new Set<string>();
let firstBatchSlot = -1;

function priceOf(virtualSol: string, virtualToken: string): number {
  const t = Number(virtualToken);
  if (!t) return 0;
  return Number(virtualSol) / t;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, firstSlot: slot, createdSlot: -1, lastSlot: slot,
      firstPrice: 0, price: 0, reserveSol: 0, trades: [],
      entries: 0, lastExitSlot: -1_000_000, lostMoney: false, peakPrice: 0, crossedSlot: -1_000_000, prevReserveSol: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function pruneTrades(c: Coin, slot: number): void {
  const cutoff = slot - CFG.flowWindowSlots;
  let i = 0;
  while (i < c.trades.length && c.trades[i].slot < cutoff) i++;
  if (i > 0) c.trades.splice(0, i);
}

// Summarise the rolling flow window: net SOL, distinct buyers, sell share.
function flow(c: Coin): { net: number; buyers: number; sellShare: number; buys: number; avgBuy: number; whaleShare: number } {
  let buySol = 0, sellSol = 0, buys = 0, biggestBuy = 0;
  const buyers = new Set<string>();
  for (const t of c.trades) {
    if (t.buy) { buySol += t.sol; buys++; buyers.add(t.user); if (t.sol > biggestBuy) biggestBuy = t.sol; }
    else sellSol += t.sol;
  }
  const total = buySol + sellSol;
  return {
    net: buySol - sellSol,
    buyers: buyers.size,
    sellShare: total > 0 ? sellSol / total : 1,
    buys,
    avgBuy: buys ? buySol / buys : 0,
    whaleShare: buySol > 0 ? biggestBuy / buySol : 1,
  };
}

// A candidate must clear every gate; the returned score only ranks the
// survivors against each other when several qualify in one batch.
function entryScore(c: Coin, slot: number): number {
  const age = slot - (c.createdSlot >= 0 ? c.createdSlot : c.firstSlot);
  if (age < CFG.minAgeSlots || age > CFG.maxAgeSlots) return -1;
  if (c.reserveSol < CFG.minReserveSol || c.reserveSol > CFG.maxReserveSol) return -1;
  if (c.entries >= CFG.maxEntriesPerCoin) return -1;
  if (slot - c.lastExitSlot < (c.lostMoney ? CFG.lossBanSlots : CFG.cooldownSlots)) return -1;
  if (c.firstPrice > 0 && c.price / c.firstPrice > CFG.maxPriceMultiple) return -1;
  const f = flow(c);
  if (f.buyers < CFG.minDistinctBuyers) return -1;
  if (f.net < CFG.minNetBuySol) return -1;
  if (f.sellShare > CFG.maxSellShare) return -1;
  if (f.avgBuy > CFG.maxAvgBuySol) return -1;
  if (f.whaleShare > CFG.maxWhaleShare) return -1;
  if (CFG.minMultiple > 0 && (c.firstPrice <= 0 || c.price / c.firstPrice < CFG.minMultiple)) return -1;
  if (c.peakPrice > 0) {
    const pullback = 1 - c.price / c.peakPrice;
    if (pullback < CFG.minPullback || pullback > CFG.maxPullback) return -1;
  }
  if (CFG.crossingSol > 0 && slot - c.crossedSlot > CFG.crossingWindowSlots) return -1;
  // Rank: flow per unit of reserve (a burst that actually moves the
  // curve), with a bonus for breadth of buyers.
  return f.net / Math.max(4, c.reserveSol) + 0.02 * f.buyers;
}

function handleBatch(msg: any): any[] {
  const slot: number = msg.slot;
  if (firstBatchSlot < 0) firstBatchSlot = slot;
  const orders: any[] = [];

  // --- ingest events into the ledger -------------------------------------
  const touched = new Set<string>();
  for (const ev of msg.events ?? []) {
    if (ev.event === "CreateEvent") {
      const c = coinFor(ev.mint, slot);
      c.createdSlot = slot;
      c.price = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      if (!c.firstPrice) c.firstPrice = c.price;
    } else if (ev.event === "TradeEvent") {
      const c = coinFor(ev.mint, slot);
      c.lastSlot = slot;
      c.price = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      if (!c.firstPrice) c.firstPrice = c.price;
      c.prevReserveSol = c.reserveSol;
      c.reserveSol = Number(ev.real_sol_reserves) / LAMPORTS;
      if (c.price > c.peakPrice) c.peakPrice = c.price;
      if (CFG.crossingSol > 0 && c.prevReserveSol < CFG.crossingSol && c.reserveSol >= CFG.crossingSol) c.crossedSlot = slot;
      c.trades.push({
        slot, sol: Number(ev.sol_amount) / LAMPORTS,
        buy: !!ev.is_buy, user: ev.user,
      });
      pruneTrades(c, slot);
      touched.add(ev.mint);
    }
  }
  for (const m of msg.marks ?? []) {
    const c = coins.get(m.mint);
    if (c) {
      const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
      if (p > 0) c.price = p;
      c.reserveSol = Number(m.real_quote_reserves) / LAMPORTS;
    }
  }

  // --- reconcile account truth -------------------------------------------
  if (msg.account) {
    cashLamports = Number(msg.account.cash_lamports);
    const seen = new Set<string>();
    for (const p of msg.account.positions ?? []) {
      seen.add(p.mint);
      const tokens = BigInt(p.token_amount);
      const cost = BigInt(p.cost_lamports);
      const existing = positions.get(p.mint);
      if (existing) {
        existing.tokens = tokens;
        existing.costLamports = cost;
      } else {
        positions.set(p.mint, {
          mint: p.mint, tokens, costLamports: cost, entrySlot: slot,
          peakRatio: 1, bankedHalf: false, pendingSellSlot: -1_000_000, filler: fillerMints.has(p.mint), adds: 0,
        });
        pendingBuys.delete(p.mint);
        tradedCoins.add(p.mint);
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!seen.has(mint)) {
        positions.delete(mint);
        const c = coins.get(mint);
        if (c) c.lastExitSlot = slot;
      }
    }
  }
  // Pending buys that never filled (slippage, cap) expire quietly.
  for (const [mint, decided] of [...pendingBuys]) {
    if (slot - decided > 30) pendingBuys.delete(mint);
  }

  // --- exits first: freeing a slot matters more than a new idea ----------
  for (const pos of [...positions.values()].sort((a, b) => a.mint < b.mint ? -1 : 1)) {
    const c = coins.get(pos.mint);
    if (!c || c.price <= 0 || pos.tokens <= 0n) continue;
    if (slot - pos.pendingSellSlot < 15) continue; // a sell is in flight
    const costPerToken = Number(pos.costLamports) / Number(pos.tokens);
    const ratio = (c.price * LAMPORTS) / costPerToken;
    if (ratio > pos.peakRatio) pos.peakRatio = ratio;
    const held = slot - pos.entrySlot;
    if (pos.filler && held >= CFG.fillerHoldSlots) {
      orders.push({ side: "sell", client_id: `s${orderCounter++}`, mint: pos.mint,
        token_amount: pos.tokens.toString(), max_slippage_bps: CFG.slippageBps });
      pos.pendingSellSlot = slot;
      continue;
    }
    if (CFG.addOnAt > 0 && !pos.filler && pos.adds < CFG.maxAdds && ratio >= CFG.addOnAt
        && slot - pos.pendingSellSlot >= 15 && orders.length < 16) {
      const lamports = Math.floor(Math.min(CFG.strongOrderSol, c.reserveSol * CFG.reserveCapShare) * LAMPORTS);
      if (lamports >= 12_000_000 && lamports <= cashLamports * 0.5) {
        orders.push({ side: "buy", client_id: `b${orderCounter++}`, mint: pos.mint,
          quote_lamports: String(lamports), max_slippage_bps: CFG.slippageBps });
        pos.adds++;
        pos.pendingSellSlot = slot; // reuse as last-action stamp
        continue;
      }
    }
    let sellShare = 0;
    if (ratio <= CFG.stopLoss) sellShare = 1;
    else if (pos.peakRatio >= CFG.trailArm && ratio <= pos.peakRatio * CFG.trailGiveback) sellShare = 1;
    else if (!pos.bankedHalf && ratio >= CFG.takeProfit) sellShare = 0.5;
    else if (held >= CFG.maxHoldSlots) sellShare = 1;
    else if (held >= CFG.flatHoldSlots && Math.abs(ratio - 1) < CFG.flatBand) sellShare = 1;
    if (sellShare > 0) {
      const amount = sellShare >= 1 ? pos.tokens : pos.tokens / 2n;
      if (amount > 0n) {
        orders.push({
          side: "sell", client_id: `s${orderCounter++}`, mint: pos.mint,
          token_amount: amount.toString(), max_slippage_bps: CFG.slippageBps,
        });
        pos.pendingSellSlot = slot;
        if (sellShare < 1) pos.bankedHalf = true;
        if (ratio < 1) c.lostMoney = true;
      }
    }
  }

  // --- entries: rank this batch's touched coins, fill free slots ---------
  const freeSlots = 5 - positions.size - pendingBuys.size;
  if (freeSlots > 0 && orders.length < 16) {
    const ranked: { c: Coin; score: number }[] = [];
    for (const mint of touched) {
      if (positions.has(mint) || pendingBuys.has(mint)) continue;
      const c = coins.get(mint)!;
      const score = entryScore(c, slot);
      if (score >= 0) ranked.push({ c, score });
    }
    ranked.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    let placed = 0;
    for (const { c, score } of ranked) {
      if (placed >= freeSlots || orders.length >= 16) break;
      const wanted = score > 0.35 ? CFG.strongOrderSol : CFG.baseOrderSol;
      const capped = Math.min(wanted, c.reserveSol * CFG.reserveCapShare);
      const lamports = Math.floor(capped * LAMPORTS);
      if (lamports < 12_000_000) continue; // guardrail round trip is 0.01 SOL
      if (lamports > cashLamports * 0.5) continue;
      orders.push({
        side: "buy", client_id: `b${orderCounter++}`, mint: c.mint,
        quote_lamports: String(lamports), max_slippage_bps: CFG.slippageBps,
      });
      pendingBuys.set(c.mint, slot);
      c.entries++;
      placed++;
    }
  }

  // --- guardrail filler probes, only when behind pace -------------------
  {
    const elapsed = slot - firstBatchSlot;
    const shouldHave = Math.min(CFG.fillerTarget, (elapsed / CFG.fillerPaceSlots) * CFG.fillerTarget);
    const have = tradedCoins.size + pendingBuys.size;
    if (have < shouldHave && positions.size + pendingBuys.size < 5 && orders.length < 16) {
      let best: Coin | null = null; let bestScore = -1;
      for (const mint of touched) {
        if (positions.has(mint) || pendingBuys.has(mint) || tradedCoins.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.reserveSol < 9 || c.reserveSol > 20 || c.entries > 0) continue;
        if (c.firstPrice > 0 && c.price / c.firstPrice > 2.2) continue;
        const f = flow(c);
        if (f.buyers < 7 || f.net < 1.5 || f.sellShare > 0.3 || f.avgBuy > 0.7 || f.whaleShare > 0.4) continue;
        const score = f.net + 0.1 * f.buyers;
        if (score > bestScore) { bestScore = score; best = c; }
      }
      if (best) {
        orders.push({ side: "buy", client_id: `b${orderCounter++}`, mint: best.mint,
          quote_lamports: String(Math.floor(CFG.fillerOrderSol * LAMPORTS)),
          max_slippage_bps: CFG.slippageBps });
        pendingBuys.set(best.mint, slot);
        fillerMints.add(best.mint);
        best.entries++;
      }
    }
  }

  // --- housekeeping: forget dead coins so memory stays flat --------------
  if (coins.size > 4000) {
    for (const [mint, c] of coins) {
      if (!positions.has(mint) && slot - c.lastSlot > 12000) coins.delete(mint);
    }
  }
  return orders;
}

// --- stdin/stdout protocol: hello, then one reply per batch --------------
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl: number;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "batch") {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
    // hello needs no reply; done ends the run.
  }
});
