/*
 * sample.js: SIMULATED option chains (not market data).
 * Used only for offline testing and the preview build, where live data cannot be fetched.
 * Prices come from a Heston model with per-ticker parameters, plus realistic bid/ask spreads,
 * quote noise, stale/zero bids and a few bad prints, so every filter in the pipeline gets exercised.
 */
(function (root) {
  'use strict';
  const E = root.VolEngine || (typeof require !== 'undefined' ? require('./engine.js') : null);

  const PROFILES = {
    AAPL: { S: 255, q: 0.004, v0: 0.060, theta: 0.075, kappa: 1.6, xi: 0.75, rho: -0.62 },
    MSFT: { S: 480, q: 0.007, v0: 0.050, theta: 0.068, kappa: 1.5, xi: 0.60, rho: -0.60 },
    GOOGL: { S: 300, q: 0.003, v0: 0.080, theta: 0.085, kappa: 1.4, xi: 0.70, rho: -0.55 },
    AMZN: { S: 230, q: 0.000, v0: 0.090, theta: 0.095, kappa: 1.5, xi: 0.80, rho: -0.55 },
    NVDA: { S: 180, q: 0.0002, v0: 0.200, theta: 0.170, kappa: 1.8, xi: 1.00, rho: -0.45 },
    META: { S: 650, q: 0.003, v0: 0.100, theta: 0.110, kappa: 1.5, xi: 0.85, rho: -0.55 },
    TSLA: { S: 420, q: 0.000, v0: 0.360, theta: 0.320, kappa: 1.6, xi: 1.20, rho: -0.25 },
  };

  function rng(seed) { // mulberry32
    let a = seed >>> 0;
    return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  }
  const gauss = r => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const pad = n => String(n).padStart(2, '0');
  const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

  function expiries(asOfDate) {
    const out = new Set(), d0 = new Date(asOfDate.getTime());
    const fri = new Date(d0); fri.setUTCDate(fri.getUTCDate() + ((5 - fri.getUTCDay() + 7) % 7 || 7));
    for (let i = 0; i < 6; i++) { const d = new Date(fri); d.setUTCDate(d.getUTCDate() + 7 * i); out.add(ymd(d)); }
    const thirdFri = (y, m) => { const d = new Date(Date.UTC(y, m, 1)); d.setUTCDate(1 + ((5 - d.getUTCDay() + 7) % 7) + 14); return d; };
    const y = d0.getUTCFullYear(), m = d0.getUTCMonth();
    for (const add of [1, 2, 3, 4, 5, 6, 9, 12, 13, 18, 24, 25]) {
      const d = thirdFri(y + Math.floor((m + add) / 12), (m + add) % 12);
      if (d > d0) out.add(ymd(d));
    }
    return [...out].sort();
  }

  function strikes(S) {
    const base = S < 100 ? 1 : S < 250 ? 2.5 : S < 500 ? 5 : 10;
    const ks = new Set();
    for (let K = Math.ceil(S * 0.35 / base) * base; K <= S * 2.2; K += base) {
      const m = Math.abs(K / S - 1);
      const step = m < 0.15 ? base : m < 0.4 ? 2 * base : 4 * base;
      if (Math.abs(Math.round(K / step) * step - K) < 1e-9) ks.add(+K.toFixed(2));
    }
    return [...ks].sort((a, b) => a - b);
  }

  function makeSampleChain(ticker, asOfStr) {
    const P = PROFILES[ticker] || PROFILES.AAPL;
    const r = rng([...ticker].reduce((a, c) => a * 31 + c.charCodeAt(0), 7));
    const asOf = asOfStr || '2026-12-11 16:15:00';
    const asOfUtc = E.parseNyTime(asOf), rate = 0.043;
    const quotes = [];
    const Ks = strikes(P.S);
    for (const exp of expiries(new Date(asOfUtc))) {
      const T = (E.expiryUtc(exp) - asOfUtc) / (365 * 864e5);
      if (T <= 0) continue;
      const F = P.S * Math.exp((rate - P.q) * T), D = Math.exp(-rate * T);
      // longer-dated expiries list fewer far strikes
      const sd = Math.sqrt(P.theta * T) + 0.03;
      const KsT = Ks.filter(K => Math.abs(Math.log(K / F)) < 5.5 * sd);
      const calls = E.hestonSlice(F, D, T, KsT, KsT.map(() => true), P);
      KsT.forEach((K, i) => {
        for (const isCall of [true, false]) {
          let fair = isCall ? calls[i] : calls[i] - D * (F - K);
          if (!(fair > 0)) fair = 0;
          const otm = isCall ? K > F : K < F;
          const far = Math.abs(Math.log(K / F)) / sd;
          let half = Math.max(0.01, 0.012 * fair + 0.015 + 0.01 * far * Math.sqrt(fair + 0.01));
          if (T > 1) half *= 1.4;
          let mid = fair + gauss(r) * 0.25 * half;
          if (r() < 0.01 && otm) mid *= 1 + (r() < 0.5 ? -0.35 : 0.45); // bad print
          let bid = Math.max(0, Math.round((mid - half) * 100) / 100);
          let ask = Math.round((mid + half) * 100) / 100;
          if (fair < 0.03) { bid = 0; ask = Math.max(0.01, ask); }
          if (r() < 0.02) bid = 0; // stale / one-sided quote
          const liquidity = Math.exp(-0.6 * far) * (T < 0.3 ? 1 : 0.4);
          const vol = r() < liquidity ? Math.round(r() * 5000 * liquidity) : 0;
          const oi = r() < 0.9 ? Math.round(r() * 20000 * liquidity) : 0;
          quotes.push([exp, isCall ? 'C' : 'P', K, bid, ask, vol, oi, Math.round(mid * 100) / 100]);
        }
      });
    }
    return {
      ticker, spot: P.S, asOf, quotes, simulated: true,
      source: 'Simulated sample data (Heston model, not market prices)',
      trueParams: P,
    };
  }

  const Sample = { makeSampleChain, PROFILES };
  if (typeof module !== 'undefined' && module.exports) module.exports = Sample;
  root.VolSample = Sample;
})(typeof self !== 'undefined' ? self : this);
