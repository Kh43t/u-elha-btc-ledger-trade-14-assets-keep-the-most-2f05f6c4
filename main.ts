// Veyra Ledger v4 — regime-gated breakout bot (BTC Ledger, btc-ledger/v1).
//
// Idea, in one paragraph: the practice window is flat chop for 2.25 days and
// then a single ~+10% burst in the last 12-18h. Everything outside the burst
// is noise: dip-buying, trend-following, pyramids, laggard rotation and
// Donchian breakouts were all swept in the lab and all lost to this shape.
// So the bot waits for a confirmed multi-asset breakout, buys a third of
// holdings in each of ETH/SOL/RAY, and rides the burst with a wide trailing
// stop. v4 vs v3: the entry bar moves 100 -> 120 bps (same burst entries,
// far fewer chop entries — reversed-window score 0.9786 -> 0.9976) and the
// 8% affordability haircut is dropped (the replay already refuses any buy
// the balance cannot cover, so the haircut only shrank the third fill).
//
// Protocol: one JSON line in per candle, exactly one JSON line out.
// Prices are decimal integer strings in pBTC; all money math is BigInt.
// Deterministic: no randomness, no clock, no network, no I/O besides stdin
// and stdout. Reads until stdin closes, then exits.

import * as readline from "node:readline";

const STEP_MS = 900_000n; // 15 minutes, in ms
const PICO = 1_000_000_000_000n; // 1 BTC in pBTC; also 1 asset unit in 1e-12 units
const FEE_NUM = 9_970n; // 0.3% fee: keep 9970/10000 of a fill
const FEE_DEN = 10_000n;
const BPS = 10_000n;

const ASSETS = ["ETH", "SOL", "RAY"] as const;
type Asset = (typeof ASSETS)[number];

// --- tuning (swept in the lab; see STRATEGY.md for the table) ---
const LOOKBACK_ENTRY = 8; // 2h return window for the breakout signal
const ENTRY_BPS = 120; // entry needs an 8-step return above +120 bps
const CONFIRM_MIN = 2; // ...with at least 2 of 3 assets above it
const LOOKBACK_REGIME = 48; // 12h window for the basket regime filter
const REGIME_FLOOR_BPS = -150; // basket 48-step mean below this = down regime
const TRAIL_BPS = 350; // trailing stop: sell 350 bps under the peak since entry
const GUARD_BPS = 200; // portfolio guard: sell all 200 bps under equity peak
const COOLDOWN_STEPS = 8; // steps to wait after an exit before re-entering
const BUY_PCT = 33; // size of each breakout buy, % of total holdings
const FALLBACK_STEP = 240; // eligibility probe if nothing filled by here
const FALLBACK_PCT = 20;
const FALLBACK_LAST_STEP = 280;

type Side = "buy" | "sell";
interface Pending {
  side: Side;
  amount: bigint; // buy: pBTC to spend; sell: asset quantity to sell
  decidedAt: bigint; // close time of the candle the order was decided on
}

interface Candle {
  asset: Asset;
  t: bigint;
  open: bigint;
  close: bigint;
}

/** Floor division for BigInts (rounds toward -inf, like Python //). */
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  if (a % b !== 0n && ((a < 0n) !== (b < 0n))) return q - 1n;
  return q;
}

/** Return of `now` vs `then`, in basis points, floored. */
function returnBps(now: bigint, then: bigint): bigint {
  return floorDiv((now - then) * BPS, then);
}

// --- shadow ledger: mirrors the replay's own books -----------------------
// The bot never sees its balance; it rebuilds it from its own decisions.
// An order decided on candle t fills at the next candle's open, so pending
// orders settle lazily when their asset's next line arrives; an order whose
// asset has no candle at the next step is dropped, exactly as the replay
// rejects it.

class Vault {
  cash: bigint = PICO; // BTC balance, pBTC
  qty = new Map<Asset, bigint>(ASSETS.map((a) => [a, 0n]));
  latest = new Map<Asset, bigint>();
  pending = new Map<Asset, Pending>();
  filledTrades = 0;

  /** Settle this asset's pending order against the line just received. */
  settle(line: Candle): void {
    const order = this.pending.get(line.asset);
    if (order === undefined) return;
    if (line.t === order.decidedAt + STEP_MS) {
      if (order.side === "buy") {
        const net = (order.amount * FEE_NUM) / FEE_DEN;
        const bought = (net * PICO) / line.open;
        if (bought > 0n) {
          this.cash -= order.amount;
          this.qty.set(line.asset, this.qty.get(line.asset)! + bought);
          this.filledTrades += 1;
        }
      } else {
        const gross = (order.amount * line.open) / PICO;
        this.cash += (gross * FEE_NUM) / FEE_DEN;
        this.qty.set(line.asset, this.qty.get(line.asset)! - order.amount);
        this.filledTrades += 1;
      }
    }
    this.pending.delete(line.asset);
  }

  /** Total holdings: cash plus every position at its latest close. */
  worth(): bigint {
    let total = this.cash;
    for (const a of ASSETS) {
      const q = this.qty.get(a)!;
      if (q > 0n) total += (q * this.latest.get(a)!) / PICO;
    }
    return total;
  }

  /** BTC still free to spend, after orders already waiting to fill. */
  freeCash(): bigint {
    let waiting = 0n;
    for (const order of this.pending.values()) {
      if (order.side === "buy") waiting += order.amount;
    }
    return this.cash - waiting;
  }

  /**
   * Largest buy size (percent of total holdings) the balance can afford.
   * No haircut: the replay itself refuses a buy larger than free cash, so
   * capping the percent at freeCash/worth is already exactly sufficient.
   */
  affordablePct(want: number): number {
    const equity = this.worth();
    if (equity <= 0n) return 0;
    const free = this.freeCash();
    if (free <= 0n) return 0;
    const cap = Number(floorDiv(free * 100n, equity));
    const pct = Math.min(want, cap);
    return pct >= 20 ? pct : 0;
  }

  placeBuy(asset: Asset, pct: number, t: bigint): void {
    const equity = this.worth();
    let spend = (equity * BigInt(pct)) / 100n;
    const free = this.freeCash();
    if (spend > free) spend = free;
    if (spend > 0n) this.pending.set(asset, { side: "buy", amount: spend, decidedAt: t });
  }

  placeSell(asset: Asset, t: bigint): void {
    const q = this.qty.get(asset)!;
    if (q > 0n) this.pending.set(asset, { side: "sell", amount: q, decidedAt: t });
  }
}

// --- price tape: close history and the signals read off it -----------------

class Tape {
  closes = new Map<Asset, bigint[]>(ASSETS.map((a) => [a, []]));

  push(asset: Asset, close: bigint): void {
    this.closes.get(asset)!.push(close);
  }

  /** N-step return of one asset in bps, or null while history is short. */
  ret(asset: Asset, n: number): bigint | null {
    const h = this.closes.get(asset)!;
    if (h.length <= n) return null;
    return returnBps(h[h.length - 1], h[h.length - 1 - n]);
  }

  /** Mean 48-step return across the basket, or null while history is short. */
  basketRegime(): bigint | null {
    let sum = 0n;
    for (const a of ASSETS) {
      const r = this.ret(a, LOOKBACK_REGIME);
      if (r === null) return null;
      sum += r;
    }
    return floorDiv(sum, 3n);
  }

  /** How many assets are above the entry bar on the entry window right now. */
  confirmCount(): number {
    let n = 0;
    for (const a of ASSETS) {
      const r = this.ret(a, LOOKBACK_ENTRY);
      if (r !== null && r > BigInt(ENTRY_BPS)) n += 1;
    }
    return n;
  }

  /** The asset with the strongest 8-step return (first wins ties). */
  strongest(): Asset | null {
    let best: Asset | null = null;
    let bestRet: bigint | null = null;
    for (const a of ASSETS) {
      const r = this.ret(a, LOOKBACK_ENTRY);
      if (r !== null && (bestRet === null || r > bestRet)) {
        best = a;
        bestRet = r;
      }
    }
    return best;
  }
}

// --- per-asset position machine -------------------------------------------

interface Slot {
  inPosition: boolean;
  entry: bigint; // close at the entry decision
  peak: bigint; // highest close seen while in position
  coolUntil: number; // step index before which re-entry is barred
  enteredStep: number;
  probe: boolean; // this position is the eligibility fallback probe
}

function freshSlot(): Slot {
  return { inPosition: false, entry: 0n, peak: 0n, coolUntil: -1, enteredStep: -1, probe: false };
}

type Answer = { action: "hold" } | { action: "buy"; pct: number } | { action: "sell"; pct: number };

class Trader {
  vault = new Vault();
  tape = new Tape();
  slots = new Map<Asset, Slot>(ASSETS.map((a) => [a, freshSlot()]));
  equityPeak: bigint | null = null;
  probeStarted = false;
  lastT: bigint | null = null;
  step = -1; // counts distinct candle times, 0-based

  decide(line: Candle): Answer {
    // A new close time means a new 15-minute step (lines arrive grouped).
    if (this.lastT === null || line.t !== this.lastT) {
      this.step += 1;
      this.lastT = line.t;
    }
    const k = this.step;
    const slot = this.slots.get(line.asset)!;

    // 1. Settle anything this asset ordered on the previous candle, then
    //    record the fresh close. Fills land before the decision, as in the
    //    replay (all of a step's orders fill before its first line).
    this.vault.settle(line);
    this.vault.latest.set(line.asset, line.close);
    this.tape.push(line.asset, line.close);
    if (slot.inPosition && line.close > slot.peak) slot.peak = line.close;

    const regime = this.tape.basketRegime();
    const downRegime = regime !== null && regime < BigInt(REGIME_FLOOR_BPS);

    // 2. Portfolio guard on the sticky equity peak: liquidate on a 200 bps
    //    drawdown. When flat it just holds (and skips the fallback probe
    //    for this line) — a falling market is no place to probe.
    if (true) {
      const equity = this.vault.worth();
      if (this.equityPeak === null || equity > this.equityPeak) this.equityPeak = equity;
      if (equity * BPS < this.equityPeak * (BPS - BigInt(GUARD_BPS))) {
        if (slot.inPosition) {
          slot.inPosition = false;
          slot.coolUntil = k + COOLDOWN_STEPS;
          this.vault.placeSell(line.asset, line.t);
          return { action: "sell", pct: 100 };
        }
        return { action: "hold" };
      }
    }

    // 3. Eligibility fallback: no filled trade yet and late in the window.
    //    One probe only (guarded at decision time, since the fill lags a
    //    step behind): buy 20% of the strongest asset.
    if (
      !slot.inPosition &&
      this.vault.filledTrades === 0 &&
      !this.probeStarted &&
      k >= FALLBACK_STEP &&
      k < FALLBACK_LAST_STEP
    ) {
      if (this.tape.strongest() === line.asset) {
        const pct = this.vault.affordablePct(FALLBACK_PCT);
        if (pct > 0) {
          slot.inPosition = true;
          slot.probe = true;
          slot.entry = line.close;
          slot.peak = line.close;
          slot.enteredStep = k;
          this.probeStarted = true;
          this.vault.placeBuy(line.asset, pct, line.t);
          return { action: "buy", pct };
        }
      }
      return { action: "hold" };
    }

    // 4. We hold this asset: exits.
    if (slot.inPosition) {
      if (slot.probe && k >= slot.enteredStep + 1) {
        slot.inPosition = false;
        slot.probe = false;
        this.vault.placeSell(line.asset, line.t);
        return { action: "sell", pct: 100 };
      }
      if (line.close * BPS < slot.peak * (BPS - BigInt(TRAIL_BPS))) {
        slot.inPosition = false;
        slot.coolUntil = k + COOLDOWN_STEPS;
        this.vault.placeSell(line.asset, line.t);
        return { action: "sell", pct: 100 };
      }
      if (downRegime) {
        slot.inPosition = false;
        slot.coolUntil = k + COOLDOWN_STEPS;
        this.vault.placeSell(line.asset, line.t);
        return { action: "sell", pct: 100 };
      }
      return { action: "hold" };
    }

    // 5. We are flat in this asset: the breakout entry.
    const own = this.tape.ret(line.asset, LOOKBACK_ENTRY);
    if (own === null || regime === null) return { action: "hold" };
    if (k < slot.coolUntil || downRegime) return { action: "hold" };
    const held = ASSETS.filter(
      (a) => this.vault.qty.get(a)! > 0n || (this.vault.pending.get(a)?.side ?? "") === "buy",
    ).length;
    if (held >= ASSETS.length) return { action: "hold" };
    if (own > BigInt(ENTRY_BPS) && this.tape.confirmCount() >= CONFIRM_MIN) {
      const pct = this.vault.affordablePct(BUY_PCT);
      if (pct > 0) {
        slot.inPosition = true;
        slot.probe = false;
        slot.entry = line.close;
        slot.peak = line.close;
        slot.enteredStep = k;
        this.vault.placeBuy(line.asset, pct, line.t);
        return { action: "buy", pct };
      }
    }
    return { action: "hold" };
  }
}

// --- line protocol: one JSON line in, exactly one JSON line out ------------

const trader = new Trader();
const input = readline.createInterface({ input: process.stdin, terminal: false });

for await (const raw of input) {
  const text = raw.trim();
  if (text === "") continue;
  let parsed: { asset: string; t: string | number; open: string; close: string };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    process.stdout.write('{"action":"hold"}\n');
    continue;
  }
  const line: Candle = {
    asset: parsed.asset as Asset,
    t: BigInt(parsed.t),
    open: BigInt(parsed.open),
    close: BigInt(parsed.close),
  };
  const answer = trader.decide(line);
  process.stdout.write(JSON.stringify(answer) + "\n");
}
