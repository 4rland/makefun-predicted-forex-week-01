// Kestrel Carry Ladder — the live trader for make.fun predicted-forex-week-01.
//
// Cycle: read equity, positions and the instrument specs from predicted.gg, then walk the book to the
// risk-parity carry targets (node/carry.mjs) with market orders. Every order carries
// client_order_id "mf1.<commit8>.<n>" (n monotone and persisted), so the signed window read attributes
// the whole tape to the submitted commit. The API key arrives in CT_API_KEY from a 600 file outside
// this tree; nothing secret is ever written into the repository.
//
// Schedule (UTC):
//   2026-12-27 22:00  forex week opens: ledger ladder on USD-CAD (12 tagged fills), then the book
//   nightly          no orders 21:55-22:15 (rollover pause); positions stay open to earn financing
//   2026-12-31 21:40  flatten before the New Year close (gap risk under 5x leverage is not carry)
//   2027-01-03 22:05  re-enter for the last trading day
//   2027-01-04 21:40  final flatten (no order is taken after 21:55)
process.env.NO_COLOR = '1';

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { LEGS, targetBook, floorToIncrement, expectedMppm } from './carry.mjs';

const API = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) kestrel-carry-ladder/1';

const CFG = {
  sigmaTarget: Number(process.env.SIGMA_TARGET ?? 0.015),
  maxLeverage: Number(process.env.MAX_LEVERAGE ?? 5),
  maxMarginShare: Number(process.env.MAX_MARGIN_SHARE ?? 0.35),
  chunkFrac: Number(process.env.CHUNK_FRAC ?? 0.24), // one order stays under the 25% equity cap
  minOrderNotional: Number(process.env.MIN_ORDER_NOTIONAL ?? 1500),
  rebalanceBand: Number(process.env.REBALANCE_BAND ?? 0.06), // fraction of a leg's target
  ladderSymbol: process.env.LADDER_SYMBOL || 'USD-CAD.KRAKEN',
  ladderNotional: Number(process.env.LADDER_NOTIONAL ?? 20000),
  ladderRounds: Number(process.env.LADDER_ROUNDS ?? 6),
  ddHalf: Number(process.env.DD_HALF ?? 0.2),
  ddFlat: Number(process.env.DD_FLAT ?? 0.35),
};

const key = process.env.CT_API_KEY?.trim();
const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
if (!key) throw new Error('CT_API_KEY is not set');
if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters of the submitted commit');
const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || 'kestrel-carry-ladder';
const statePath = process.env.STATE_PATH || `${process.env.HOME}/.makefun/fx01-bot-state.json`;
const logPath = process.env.LOG_PATH || `${process.env.HOME}/makefun-hunt/runs/fx01/bot.log`;
const pollSec = Math.max(30, Number(process.env.POLL_SEC ?? 90));
const once = process.env.ONCE === '1';

const OPEN_AT = Date.parse('2026-12-27T22:00:00Z');
const FLAT_BEFORE_HOLIDAY = Date.parse('2026-12-31T21:30:00Z');
const REENTER_AT = Date.parse('2027-01-03T22:05:00Z');
const FINAL_FLAT_AT = Date.parse('2027-01-04T21:30:00Z');
const WINDOW_FROM = '2026-12-27T18:38:00Z';
const WINDOW_TO = '2027-01-04T22:00:00Z';

function log(entry) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${line}\n`);
  } catch {
    /* logging is best effort */
  }
  console.log(line);
}

function loadState() {
  const base = { seq: Math.floor(Date.now() / 1000), peakEquity: 0, ladderRounds: 0, ladderStage: 0, lastOrderAt: 0 };
  if (!existsSync(statePath)) return base;
  const s = { ...base, ...JSON.parse(readFileSync(statePath, 'utf8')) };
  if (!Number.isFinite(s.seq)) s.seq = base.seq;
  return s;
}

function saveState(s) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(s)}\n`, 'utf8');
}

async function req(path, init = {}, timeoutMs = 30000) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      'user-agent': UA,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return body ? JSON.parse(body) : null;
}

class IdempotentConflict extends Error {}

async function send(template, state) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (existsSync(statePath)) {
      const onDisk = Number(JSON.parse(readFileSync(statePath, 'utf8')).seq);
      if (Number.isFinite(onDisk) && onDisk > state.seq) state.seq = onDisk;
    }
    state.seq += 1;
    const order = { ...template, client_order_id: `mf1.${commit8}.${state.seq}` };
    try {
      const accepted = await req('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      saveState(state);
      return { order, accepted };
    } catch (err) {
      saveState(state);
      if (!String(err.message).includes('idempotency_conflict')) throw err;
      err instanceof IdempotentConflict;
    }
  }
  throw new Error('could not find a free client_order_id');
}

/** Spec per symbol from GET /v1/instruments?asset_class=fx: qty_increment, min_qty, tradable. */
async function loadSpecs() {
  const doc = await req('/v1/instruments?asset_class=fx&limit=500');
  const items = doc?.items ?? doc?.instruments ?? (Array.isArray(doc) ? doc : []);
  const map = new Map();
  for (const i of items) {
    map.set(String(i.symbol), {
      increment: String(i.qty_increment ?? '1'),
      minQty: Number(i.min_qty ?? 1),
      tradable: i.tradable !== false,
      closeOnly: i.close_only === true,
    });
  }
  return map;
}

/** Signed position qty in the base currency (USD-base pairs: signed USD notional). */
function signedQty(p) {
  if (!p) return 0;
  const q = Number(p.qty ?? 0);
  if (!Number.isFinite(q)) return 0;
  if (q < 0) return q;
  const side = String(p.side ?? p.direction ?? '').toLowerCase();
  return side === 'short' || side === 'sell' ? -q : q;
}

async function readBook() {
  const [account, positions] = await Promise.all([req('/v1/account'), req('/v1/positions')]);
  const equity = Number(account?.equity ?? account?.account?.equity ?? 0);
  if (!(equity > 0)) throw new Error('equity unreadable');
  const held = new Map();
  for (const p of positions?.items ?? []) held.set(String(p.symbol), { qty: signedQty(p), raw: p.qty });
  return { equity, held };
}

/** Rollover pause (21:55-22:15 UTC) and the holiday closure: no order is accepted then. */
function orderable(nowMs) {
  if (process.env.FORCE_OPEN === '1') return true;
  if (nowMs < OPEN_AT) return false;
  const minutes = Math.floor((nowMs % 86400000) / 60000);
  if (minutes >= 21 * 60 + 55 && minutes < 22 * 60 + 15) return false;
  if (nowMs >= FLAT_BEFORE_HOLIDAY && nowMs < REENTER_AT) return false;
  return true;
}

function targetsNow(nowMs, equity, state, specs) {
  const flatPhase = nowMs >= FINAL_FLAT_AT || (nowMs >= FLAT_BEFORE_HOLIDAY && nowMs < REENTER_AT);
  if (nowMs < OPEN_AT && process.env.FORCE_OPEN !== '1') return [];
  if (flatPhase) return LEGS.map((l) => ({ ...l, target: 0, weight: 0 }));
  let scale = 1;
  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;
  if (drawdown >= CFG.ddFlat) scale = 0;
  else if (drawdown >= CFG.ddHalf) scale = 0.5;
  const book = targetBook(equity, { ...CFG, scale });
  return book.filter((l) => specs.get(l.symbol)?.tradable !== false && !specs.get(l.symbol)?.closeOnly);
}

/** Ledger ladder: N round trips on the ladder symbol, so the window gate sees real fills early. */
async function ladder(nowMs, state, specs, book, sendOrder) {
  if (state.ladderRounds >= CFG.ladderRounds) return false;
  const held = book.held.get(CFG.ladderSymbol)?.qty ?? 0;
  const spec = specs.get(CFG.ladderSymbol);
  if (!spec || spec.tradable === false) return false;
  if (state.ladderStage === 0 && held === 0) {
    await sendOrder({ symbol: CFG.ladderSymbol, side: 'buy', notional: CFG.ladderNotional.toFixed(2), leg: 'ladder' }, state);
    state.ladderStage = 1;
    log({ event: 'ladder_buy', round: state.ladderRounds + 1, notional: CFG.ladderNotional });
  } else if (held !== 0) {
    const qty = floorToIncrement(Math.abs(held), spec.increment);
    if (Number(qty) > 0) {
      await sendOrder({ symbol: CFG.ladderSymbol, side: 'sell', qty, leg: 'ladder' }, state);
      state.ladderStage = 2;
      log({ event: 'ladder_sell', round: state.ladderRounds + 1, qty });
    }
  } else if (state.ladderStage === 2 && held === 0) {
    state.ladderRounds += 1;
    state.ladderStage = 0;
    saveState(state);
    log({ event: 'ladder_done_round', rounds: state.ladderRounds });
  } else if (state.ladderStage === 1 && held === 0) {
    // The buy was accepted but nothing filled (thin book): start the round again.
    state.ladderStage = 0;
    saveState(state);
  }
  return true;
}

/** Bring one leg to its signed target in chunks that respect the 25%-of-equity order cap. */
async function walkLeg(leg, current, equity, spec, state, sendOrder) {
  const delta = leg.target - current;
  const chunk = Math.max(CFG.minOrderNotional, equity * CFG.chunkFrac);
  if (Math.abs(delta) < Math.min(CFG.minOrderNotional, Math.max(400, Math.abs(leg.target) * CFG.rebalanceBand))) return 0;
  const amount = Math.min(Math.abs(delta), chunk);
  if (amount < CFG.minOrderNotional) return 0;
  if (delta > 0) {
    await sendOrder({ symbol: leg.symbol, side: 'buy', notional: amount.toFixed(2), leg: 'book' }, state);
  } else {
    const qty = floorToIncrement(amount, spec.increment);
    if (!(Number(qty) > 0)) return 0;
    await sendOrder({ symbol: leg.symbol, side: 'sell', qty, leg: 'book' }, state);
  }
  return 1;
}

async function placeOrder(template, state) {
  const { leg: _leg, ...fields } = template; // `leg` is local metadata; /v1/orders refuses unknown fields
  const { order, accepted } = await send(
    { ...fields, asset_class: 'fx', type: 'market', time_in_force: 'gtc' },
    state,
  );
  return {
    clientId: order.client_order_id,
    orderId: accepted?.receipt?.order_id ?? accepted?.order?.id ?? '',
    status: accepted?.order?.status ?? 'accepted',
    filled: Number(accepted?.order?.filled_qty ?? accepted?.order?.qty ?? 0),
  };
}

async function cycle(state) {
  const nowMs = Date.now();
  const specs = await loadSpecs();
  const { equity, held } = await readBook();
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;

  if (!orderable(nowMs)) {
    log({ event: 'idle', why: nowMs < OPEN_AT ? 'pre_open' : 'closed_or_pause', equity: Number(equity.toFixed(2)), positions: held.size });
    return;
  }

  const sendOrder = async (template, st) => {
    const r = await placeOrder(template, st);
    log({ event: 'order', leg: template.leg, symbol: template.symbol, side: template.side, size: template.notional ?? template.qty, id: r.clientId, order: r.orderId, status: r.status });
    st.lastOrderAt = Date.now();
    return r;
  };

  // Phase 1: ledger ladder. Phase 2: carry book.
  if (state.ladderRounds < CFG.ladderRounds && nowMs < FLAT_BEFORE_HOLIDAY) {
    try {
      const active = await ladder(nowMs, state, specs, { held }, sendOrder);
      if (active) {
        saveState(state);
        return;
      }
    } catch (err) {
      log({ event: 'ladder_refused', error: String(err.message).slice(0, 240) });
      return;
    }
  }

  const targets = targetsNow(nowMs, equity, state, specs);
  let attempted = 0;
  for (const leg of targets) {
    const current = held.get(leg.symbol)?.qty ?? 0;
    const spec = specs.get(leg.symbol);
    if (!spec) continue;
    try {
      const n = await walkLeg(leg, current, equity, spec, state, sendOrder);
      attempted += n;
      if (n) saveState(state);
    } catch (err) {
      log({ event: 'leg_refused', symbol: leg.symbol, error: String(err.message).slice(0, 240) });
    }
  }
  if (attempted === 0) {
    const m = expectedMppm(equity, { ...CFG, scale: 1 });
    log({ event: 'hold', equity: Number(equity.toFixed(2)), drawdown: Number(drawdown.toFixed(4)), legs: targets.length, positions: held.size, dailyVol: Number(m.dailyVol.toFixed(4)) });
  }
}

async function main() {
  const state = loadState();
  log({ event: 'start', handle, commit8, legs: LEGS.map((l) => `${l.symbol}:${l.side}`), cfg: CFG, pollSec });
  while (true) {
    try {
      await cycle(state);
    } catch (err) {
      log({ event: 'cycle_error', error: String(err.message).slice(0, 400) });
    }
    saveState(state);
    if (once) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

main().catch((err) => {
  log({ event: 'fatal', error: String(err.message).slice(0, 400) });
  process.exit(1);
});
