// Numerical checks of the pricing building blocks.
const E = require('../site/engine.js');
let fails = 0;
const check = (name, ok, info) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (info ? '  ' + info : '')); if (!ok) fails++; };

// 1. normal CDF
check('cnd(0)=0.5', Math.abs(E.cnd(0) - 0.5) < 1e-15);
check('cnd(1.96)', Math.abs(E.cnd(1.96) - 0.9750021048517795) < 1e-14);
check("cnd(-8)", Math.abs(E.cnd(-8) / 6.220960574271785e-16 - 1) < 1e-7);

// 2. Black put-call parity and IV round trip
const F = 100, D = Math.exp(-0.04 * 0.5), T = 0.5;
for (const K of [60, 90, 100, 115, 160]) for (const s of [0.08, 0.3, 1.2]) {
  const c = E.black(F, K, s * s * T, D, true), p = E.black(F, K, s * s * T, D, false);
  const par = Math.abs(c - p - D * (F - K));
  const otmCall = K >= F;
  const iv = E.bsImpliedVol(otmCall ? c : p, F, K, T, D, otmCall);
  if (par > 1e-12 || Math.abs(iv - s) > 1e-8) check(`BS K=${K} s=${s}`, false, `parity ${par} iv ${iv}`);
}
check('BS parity + IV round-trip grid', true);

// 3. Merton with lambda=0 equals BS; with jumps, parity holds
const m0 = E.mertonPrice(F, 110, T, D, true, 0.25, 0, -0.1, 0.2), b0 = E.black(F, 110, 0.0625 * T, D, true);
check('Merton(lambda=0)=BS', Math.abs(m0 - b0) < 1e-12, `${m0} vs ${b0}`);
const mc = E.mertonPrice(F, 90, T, D, true, 0.2, 0.5, -0.1, 0.15), mp = E.mertonPrice(F, 90, T, D, false, 0.2, 0.5, -0.1, 0.15);
check('Merton parity', Math.abs(mc - mp - D * (F - 90)) < 1e-10);

// 4. Heston: tiny vol-of-vol -> BS; parity; vs brute-force reference integration
const hp = { v0: 0.04, theta: 0.04, kappa: 1.5, xi: 1e-4, rho: 0 };
let worst = 0;
for (const K of [50, 80, 100, 120, 200]) for (const TT of [0.02, 0.25, 2]) {
  const h = E.hestonPrice(F, K, TT, 1, true, hp), b = E.black(F, K, 0.04 * TT, 1, true);
  worst = Math.max(worst, Math.abs(h - b));
}
check('Heston(xi->0)=BS', worst < 1e-7, `max abs diff ${worst.toExponential(2)}`);

// reference: dumb trapezoid on a huge range with tiny step, using the same CF via hestonSlice internals
function refHeston(F, K, T, p) {
  // re-derive phi with complex arithmetic (independent code path)
  const c = (re, im) => ({ re, im });
  const add = (a, b) => c(a.re + b.re, a.im + b.im), sub = (a, b) => c(a.re - b.re, a.im - b.im);
  const mul = (a, b) => c(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
  const div = (a, b) => { const m = b.re * b.re + b.im * b.im; return c((a.re * b.re + a.im * b.im) / m, (a.im * b.re - a.re * b.im) / m); };
  const exp = a => c(Math.exp(a.re) * Math.cos(a.im), Math.exp(a.re) * Math.sin(a.im));
  const log = a => c(Math.log(Math.hypot(a.re, a.im)), Math.atan2(a.im, a.re));
  const sqrt = a => { const r = Math.hypot(a.re, a.im); let x = Math.sqrt((r + a.re) / 2), y = Math.sqrt(Math.max(0, (r - a.re) / 2)); if (a.im < 0) y = -y; return c(x, y); };
  const sc = (a, s) => c(a.re * s, a.im * s);
  const phi = z => {
    const iz = c(-z.im, z.re);
    const beta = sub(c(p.kappa, 0), sc(iz, p.rho * p.xi));
    const d = sqrt(add(mul(beta, beta), sc(add(iz, mul(z, z)), p.xi * p.xi)));
    const g = div(sub(beta, d), add(beta, d));
    const e = exp(sc(d, -T));
    const one = c(1, 0);
    const C = sc(sub(sc(sub(beta, d), T), sc(log(div(sub(one, mul(g, e)), sub(one, g))), 2)), p.kappa * p.theta / (p.xi * p.xi));
    const Dv = mul(sc(sub(beta, d), 1 / (p.xi * p.xi)), div(sub(one, e), sub(one, mul(g, e))));
    return exp(add(C, sc(Dv, p.v0)));
  };
  const x = Math.log(F / K); let I = 0; const h = 0.002, U = 1500;
  for (let u = h / 2; u < U; u += h) { const ph = phi(c(u, -0.5)); I += h * (Math.cos(u * x) * ph.re - Math.sin(u * x) * ph.im) / (u * u + 0.25); }
  return F - Math.sqrt(F * K) / Math.PI * I;
}
const hp2 = { v0: 0.06, theta: 0.08, kappa: 1.6, xi: 0.9, rho: -0.65 };
worst = 0;
for (const K of [60, 95, 100, 105, 150]) for (const TT of [0.03, 0.5, 2.2]) {
  const a = E.hestonPrice(F, K, TT, 1, true, hp2), b = refHeston(F, K, TT, hp2);
  worst = Math.max(worst, Math.abs(a - b));
}
check('Heston quadrature vs brute-force reference', worst < 1e-8, `max abs diff ${worst.toExponential(2)}`);
// martingale / parity sanity
const hc = E.hestonPrice(F, 90, 1, D, true, hp2), hpu = E.hestonPrice(F, 90, 1, D, false, hp2);
check('Heston parity', Math.abs(hc - hpu - D * (F - 90)) < 1e-12);
// Heston IV skew sign: negative rho -> downside IV > upside IV
const ivd = E.bsImpliedVol(E.hestonPrice(F, 85, 0.5, 1, false, hp2), F, 85, 0.5, 1, false);
const ivu = E.bsImpliedVol(E.hestonPrice(F, 115, 0.5, 1, true, hp2), F, 115, 0.5, 1, true);
check('Heston negative skew', ivd > ivu, `${ivd.toFixed(4)} > ${ivu.toFixed(4)}`);

// 5. model implied vol round trip
for (const model of ['merton', 'heston']) {
  const params = model === 'merton' ? { lambda: 0.4, muJ: -0.1, deltaJ: 0.15 } : { kappa: 1.5, xi: 0.8, rho: -0.6 };
  let w = 0;
  for (const K of [70, 95, 105, 140]) for (const TT of [0.05, 0.7, 2]) {
    const isCall = K >= F, s = 0.27;
    const px = E.MODELS[model].price(F, K, TT, D, isCall, s, params); if (px < 1e-6) continue;
    const v = E.modelImpliedVol(model, params, px, F, K, TT, D, isCall, 0.3);
    w = Math.max(w, Math.abs(v - s));
  }
  check(`${model} implied-vol round trip (prices > 1e-6)`, w < 1e-6, `max err ${w.toExponential(2)}`);
}

// 6. time handling
const t1 = E.parseNyTime('2026-12-11 16:15:00'), t2 = E.parseNyTime('2026-07-10 16:15:00');
check('ET->UTC winter (EST)', new Date(t1).toISOString() === '2026-12-11T21:15:00.000Z', new Date(t1).toISOString());
check('ET->UTC summer (EDT)', new Date(t2).toISOString() === '2026-07-10T20:15:00.000Z', new Date(t2).toISOString());

// 7. Cboe parser
const cb = { timestamp: '2026-12-11 16:15:03', data: { symbol: 'AAPL', current_price: 250.5, options: [
  { option: 'AAPL270115C00250000', bid: 10.1, ask: 10.3, volume: 100, open_interest: 2000, last_trade_price: 10.2 },
  { option: 'AAPL1270115C00250000', bid: 1, ask: 2, volume: 1, open_interest: 1 },
  { option: 'AAPL270115P00245000', bid: '7.5', ask: '7.7', volume: 0, open_interest: 50 },
] } };
const pc = E.parseCboe(cb, 'AAPL');
check('parseCboe', pc.quotes.length === 2 && pc.quotes[0][0] === '2027-01-15' && pc.quotes[0][2] === 250 && pc.quotes[1][1] === 'P' && pc.spot === 250.5,
  JSON.stringify(pc.quotes));

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
