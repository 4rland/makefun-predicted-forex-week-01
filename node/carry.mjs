// Kestrel Carry Ladder — the strategy maths (make.fun predicted-forex-week-01).
//
// The race is scored on annualized MPPM at gamma = 10 over five forex trading-day splits:
//   g_t = ((1 + r_t) / (1 + rf_t))^(1 - gamma)
// so a book with daily mean mu and daily variance s2 scores roughly 260 * (mu - 4.5 * s2).
// Overnight financing is the only positive drift a paper FX account gets for certain, so the book
// holds the carry legs with the widest interest gap, risk-parity sized, and nothing else:
//
//   long  USD-JPY   earn USD ~4.5%, pay JPY ~0.5%   → +4.0% / yr
//   long  USD-CHF   earn USD ~4.5%, pay CHF ~0.75%  → +3.75% / yr
//   long  USD-CAD   earn USD ~4.5%, pay CAD ~3.0%   → +1.5% / yr
//   short USD-MXN   earn MXN ~9.5%, pay USD ~4.5%   → +5.0% / yr
//
// Every leg is USD-base, so one unit of the base currency is one US dollar and an order's qty in
// the base currency is its USD notional: sizing needs no external price feed at all.
//
// Risk parity: notional_i = equity * sigmaTarget / sqrt(n) / sigmaDaily_i, gross capped by the
// leverage budget and by the margin the account must keep free (5% majors, 10% others).

export const ANNUAL_DAYS = 260;

export const LEGS = [
  { symbol: 'USD-JPY.MASSIVE_FX', side: 1, carry: 0.04, vol: 0.1, margin: 0.05, minQty: 1 },
  { symbol: 'USD-CHF.MASSIVE_FX', side: 1, carry: 0.035, vol: 0.07, margin: 0.05, minQty: 1 },
  { symbol: 'USD-CAD.KRAKEN', side: 1, carry: 0.015, vol: 0.06, margin: 0.05, minQty: 5 },
  { symbol: 'USD-MXN.MASSIVE_FX', side: -1, carry: 0.045, vol: 0.13, margin: 0.1, minQty: 1 },
];

export function dailySigma(annualVol) {
  return annualVol / Math.sqrt(ANNUAL_DAYS);
}

/** Throws unless the pair is USD-base: the whole sizing model relies on qty == USD notional. */
export function usdNotional(symbol) {
  const m = /^USD-([A-Z]{3})\.(KRAKEN|MASSIVE_FX)$/.exec(symbol);
  if (!m) throw new Error(`${symbol} is not a USD-base forex pair`);
  return 1;
}

/** A quantity floored to `increment` (a decimal string like "1" or "0.00000001"), as a plain string. */
export function floorToIncrement(qty, increment) {
  const step = Number(increment);
  if (!(step > 0)) throw new Error(`bad qty_increment ${increment}`);
  const decimals = (String(increment).split('.')[1] ?? '').replace(/0+$/, '').length;
  const units = Math.floor(qty / step + 1e-9);
  const out = units * step;
  const text = decimals > 0 ? out.toFixed(decimals) : String(Math.round(out));
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}

/**
 * Signed target notional (USD) per leg for a given equity and risk budget.
 * cfg: { sigmaTarget, maxLeverage, maxMarginShare, scale (brake multiplier) }
 */
export function targetBook(equity, cfg, legs = LEGS) {
  const n = legs.length;
  const perLegSigma = cfg.sigmaTarget / Math.sqrt(n);
  const raw = legs.map((leg) => ({
    ...leg,
    notional: (equity * perLegSigma * (cfg.scale ?? 1)) / dailySigma(leg.vol),
  }));
  let gross = 0;
  for (const l of raw) gross += Math.abs(l.notional);
  let factor = 1;
  const leverageCap = cfg.maxLeverage * equity;
  if (gross > leverageCap && gross > 0) factor = Math.min(factor, leverageCap / gross);
  let margin = 0;
  for (const l of raw) margin += Math.abs(l.notional) * l.margin * factor;
  const marginCap = cfg.maxMarginShare * equity;
  if (margin > marginCap && margin > 0) factor = Math.min(factor, marginCap / (margin / factor));
  return raw.map((l) => {
    const notional = Math.abs(l.notional) * factor;
    return {
      ...l,
      target: Math.sign(l.side) * Math.floor(notional * 100) / 100,
      weight: (notional / equity) * l.side,
    };
  });
}

/** Estimated annualized MPPM of a book at its target size, net of the gamma-10 variance charge. */
export function expectedMppm(equity, cfg, legs = LEGS) {
  const book = targetBook(equity, cfg, legs);
  let carry = 0;
  let variance = 0;
  for (const leg of book) {
    const w = Math.abs(leg.target) / equity;
    carry += w * leg.carry;
    variance += (w * dailySigma(leg.vol)) ** 2;
  }
  const daily = carry / ANNUAL_DAYS - 4.5 * variance;
  return { carry, dailyVol: Math.sqrt(variance), mppm: ANNUAL_DAYS * daily };
}

export function selftest() {
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`selftest: ${msg}`);
  };
  assert(usdNotional('USD-JPY.MASSIVE_FX') === 1, 'USD-base pair notional must be 1');
  let threw = false;
  try {
    usdNotional('EUR-USD.KRAKEN');
  } catch {
    threw = true;
  }
  assert(threw, 'a non-USD-base pair must be refused');
  assert(floorToIncrement(12345.6, '1') === '12345', 'increment 1 floors to an integer');
  assert(floorToIncrement(0.000123456, '0.00000001') === '0.00012345', 'fine increment floors correctly');

  const cfg = { sigmaTarget: 0.015, maxLeverage: 5, maxMarginShare: 0.35, scale: 1 };
  const book = targetBook(100000, cfg);
  assert(book.length === LEGS.length, 'one target per leg');
  let gross = 0;
  let margin = 0;
  for (const l of book) {
    assert(Math.sign(l.target) === l.side, `${l.symbol} keeps its carry direction`);
    gross += Math.abs(l.target);
    margin += Math.abs(l.target) * l.margin;
  }
  assert(gross <= 5 * 100000 + 1e-6, `gross ${gross} within the leverage cap`);
  assert(margin <= 0.35 * 100000 + 1e-6, `margin ${margin} within the free-margin cap`);
  const m = expectedMppm(100000, cfg);
  assert(m.dailyVol > 0.005 && m.dailyVol < 0.03, `daily vol ${m.dailyVol} is in the tournament band`);
  assert(m.carry > 0.02, 'the carry book earns positive financing');
  console.log(
    `selftest ok: gross=${gross.toFixed(0)} margin=${margin.toFixed(0)} dailyVol=${m.dailyVol.toFixed(4)} carry=${m.carry.toFixed(4)} mppm=${m.mppm.toFixed(4)}`,
  );
}

if (process.argv[1] && process.argv[1].endsWith('carry.mjs')) selftest();
