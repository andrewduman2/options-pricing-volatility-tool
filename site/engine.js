/*
 * engine.js: volatility-surface engine for the Options Pricing Volatility Tool.
 *
 * The full pipeline (the site's "back end") runs here, inside the visitor's browser
 * (as a Web Worker) or in Node for testing:
 *   1. Gather & filter raw quotes  (OTM only, liquidity / spread filters, implied forwards)
 *   2. Back out implied volatility (Black-Scholes, Merton jump-diffusion or Heston; Brent root-finding)
 *   3. Smile calibration per expiry (raw SVI, robust weighted fit, outlier removal)
 *   4. Interpolate total variance w = sigma^2 T across expiries along constant forward moneyness
 *   5. Enforce no-arbitrage (butterfly + calendar), checked model-free on call prices, repaired if needed
 *
 * No dependencies. Exposes `VolEngine` (global / module.exports) and a Web Worker message API.
 */
(function (root) {
  'use strict';

  const YEAR_MS = 365 * 864e5;

  /* ------------------------------------------------------------------ *
   *  Numerics                                                           *
   * ------------------------------------------------------------------ */

  // Standard normal CDF, Hart (1968) / West (2005): double-precision accurate.
  function cnd(x) {
    const z = Math.abs(x);
    let c = 0;
    if (z <= 37) {
      const e = Math.exp(-z * z / 2);
      if (z < 7.07106781186547) {
        let n = 3.52624965998911e-02 * z + 0.700383064443688;
        n = n * z + 6.37396220353165; n = n * z + 33.912866078383; n = n * z + 112.079291497871;
        n = n * z + 221.213596169931; n = n * z + 220.206867912376;
        let d = 8.83883476483184e-02 * z + 1.75566716318264;
        d = d * z + 16.064177579207; d = d * z + 86.7807322029461; d = d * z + 296.564248779674;
        d = d * z + 637.333633378831; d = d * z + 793.826512519948; d = d * z + 440.413735824752;
        c = e * n / d;
      } else {
        let f = z + 0.65; f = z + 4 / f; f = z + 3 / f; f = z + 2 / f; f = z + 1 / f;
        c = e / f / 2.506628274631;
      }
    }
    return x <= 0 ? c : 1 - c;
  }
  const npdf = x => 0.3989422804014327 * Math.exp(-0.5 * x * x);
  const sigmoid = q => 1 / (1 + Math.exp(-q));
  const logit = p => Math.log(p / (1 - p));
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  function median(a) {
    if (!a.length) return NaN;
    const s = a.slice().sort((x, y) => x - y), m = s.length >> 1;
    return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
  }

  // Brent's method (Numerical Recipes zbrent). fa/fb may be passed in to save evaluations.
  function brent(f, a, b, tol, fa, fb) {
    tol = tol || 1e-10;
    if (fa === undefined) fa = f(a);
    if (fb === undefined) fb = f(b);
    if (!isFinite(fa) || !isFinite(fb) || fa * fb > 0) return NaN;
    if (fa === 0) return a;
    if (fb === 0) return b;
    let c = b, fc = fb, d = b - a, e = d;
    for (let i = 0; i < 100; i++) {
      if ((fb > 0 && fc > 0) || (fb < 0 && fc < 0)) { c = a; fc = fa; d = b - a; e = d; }
      if (Math.abs(fc) < Math.abs(fb)) { a = b; b = c; c = a; fa = fb; fb = fc; fc = fa; }
      const tol1 = 4.4e-16 * Math.abs(b) + 0.5 * tol, xm = 0.5 * (c - b);
      if (Math.abs(xm) <= tol1 || fb === 0) return b;
      if (Math.abs(e) >= tol1 && Math.abs(fa) > Math.abs(fb)) {
        const s = fb / fa;
        let p, q;
        if (a === c) { p = 2 * xm * s; q = 1 - s; }
        else {
          const qq = fa / fc, r = fb / fc;
          p = s * (2 * xm * qq * (qq - r) - (b - a) * (r - 1));
          q = (qq - 1) * (r - 1) * (s - 1);
        }
        if (p > 0) q = -q;
        p = Math.abs(p);
        if (2 * p < Math.min(3 * xm * q - Math.abs(tol1 * q), Math.abs(e * q))) { e = d; d = p / q; }
        else { d = xm; e = d; }
      } else { d = xm; e = d; }
      a = b; fa = fb;
      b += Math.abs(d) > tol1 ? d : (xm > 0 ? tol1 : -tol1);
      fb = f(b);
    }
    return b;
  }

  // Nelder-Mead simplex minimiser.
  function nelderMead(f, x0, step, maxIter, tol) {
    maxIter = maxIter || 600; tol = tol || 1e-10;
    const n = x0.length;
    let P = [x0.slice()];
    for (let i = 0; i < n; i++) { const p = x0.slice(); p[i] += step[i]; P.push(p); }
    let V = P.map(f);
    for (let it = 0; it < maxIter; it++) {
      const idx = V.map((v, i) => i).sort((a, b) => V[a] - V[b]);
      P = idx.map(i => P[i]); V = idx.map(i => V[i]);
      if (Math.abs(V[n] - V[0]) <= tol * (Math.abs(V[0]) + 1e-14)) break;
      const c = new Array(n).fill(0);
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) c[j] += P[i][j] / n;
      const pt = t => c.map((cj, j) => cj + t * (P[n][j] - cj));
      const xr = pt(-1), fr = f(xr);
      if (fr < V[0]) {
        const xe = pt(-2), fe = f(xe);
        if (fe < fr) { P[n] = xe; V[n] = fe; } else { P[n] = xr; V[n] = fr; }
      } else if (fr < V[n - 1]) { P[n] = xr; V[n] = fr; }
      else {
        const xc = fr < V[n] ? pt(-0.5) : pt(0.5), fc = f(xc);
        if (fc < Math.min(fr, V[n])) { P[n] = xc; V[n] = fc; }
        else {
          for (let i = 1; i <= n; i++) { P[i] = P[i].map((v, j) => P[0][j] + 0.5 * (v - P[0][j])); V[i] = f(P[i]); }
        }
      }
    }
    let b = 0;
    for (let i = 1; i <= n; i++) if (V[i] < V[b]) b = i;
    return { x: P[b], f: V[b] };
  }

  /* ------------------------------------------------------------------ *
   *  Pricing models (forward form: F = forward, D = discount factor)    *
   * ------------------------------------------------------------------ */

  // Black-76 / Black-Scholes on the forward; w = sigma^2 T (total variance).
  function black(F, K, w, D, isCall) {
    if (!(w > 0)) return D * Math.max(isCall ? F - K : K - F, 0);
    const sw = Math.sqrt(w), d1 = Math.log(F / K) / sw + 0.5 * sw, d2 = d1 - sw;
    return isCall ? D * (F * cnd(d1) - K * cnd(d2)) : D * (K * cnd(-d2) - F * cnd(-d1));
  }
  function blackVega(F, K, T, sigma, D) {
    const sw = sigma * Math.sqrt(T);
    if (!(sw > 0)) return 0;
    return D * F * npdf(Math.log(F / K) / sw + 0.5 * sw) * Math.sqrt(T);
  }

  // Black-Scholes implied vol: Newton-Raphson, falling back to Brent.
  function bsImpliedVol(price, F, K, T, D, isCall) {
    const intrinsic = D * Math.max(isCall ? F - K : K - F, 0), upper = isCall ? D * F : D * K;
    if (!(price > intrinsic) || !(price < upper) || !(T > 0)) return NaN;
    const k = Math.log(K / F);
    let s = Math.sqrt(Math.abs(2 * k) / T + 2 * Math.PI / T * Math.pow(price / (D * Math.sqrt(F * K)), 2));
    s = clamp(isFinite(s) ? s : 0.3, 0.02, 3);
    for (let i = 0; i < 30; i++) {
      const p = black(F, K, s * s * T, D, isCall) - price, v = blackVega(F, K, T, s, D);
      if (!(v > 1e-14 * F)) break;
      const step = p / v;
      const ns = s - step;
      if (!(ns > 1e-4 && ns < 10)) break;
      s = ns;
      if (Math.abs(step) < 1e-11) return s;
    }
    return brent(x => black(F, K, x * x * T, D, isCall) - price, 1e-4, 10, 1e-12);
  }

  // Merton (1976) jump-diffusion. Log-jumps ~ N(muJ, deltaJ^2), intensity lambda.
  function mertonPrice(F, K, T, D, isCall, sigma, lambda, muJ, deltaJ) {
    const m2 = muJ + 0.5 * deltaJ * deltaJ, kbar = Math.exp(m2) - 1, lT = lambda * T;
    let pn = Math.exp(-lT), cum = 0, p = 0;
    for (let n = 0; n < 80; n++) {
      if (n > 0) pn *= lT / n;
      const Fn = F * Math.exp(-lambda * kbar * T + n * m2);
      p += pn * black(Fn, K, sigma * sigma * T + n * deltaJ * deltaJ, D, isCall);
      cum += pn;
      if (n > lT && 1 - cum < 1e-13) break;
    }
    return p;
  }

  // Heston (1993). Characteristic function of X = ln(S_T/F) at z = u - i/2 ("little trap" form),
  // priced with Lewis (2001): C = D [F - sqrt(FK)/pi * Int_0^inf Re(e^{iux} phi(u - i/2)) / (u^2 + 1/4) du]
  const GLX = [-0.9894009349916499, -0.9445750230732326, -0.8656312023878318, -0.7554044083550030,
    -0.6178762444026438, -0.4580167776572274, -0.2816035507792589, -0.0950125098376374,
    0.0950125098376374, 0.2816035507792589, 0.4580167776572274, 0.6178762444026438,
    0.7554044083550030, 0.8656312023878318, 0.9445750230732326, 0.9894009349916499];
  const GLW = [0.0271524594117541, 0.0622535239386479, 0.0951585116824928, 0.1246289712555339,
    0.1495959888165767, 0.1691565193950025, 0.1826034150449236, 0.1894506104550685,
    0.1894506104550685, 0.1826034150449236, 0.1691565193950025, 0.1495959888165767,
    0.1246289712555339, 0.0951585116824928, 0.0622535239386479, 0.0271524594117541];

  function hestonNodes(T, p) {
    const k = Math.max(p.kappa, 1e-6);
    let w = p.theta * T + (p.v0 - p.theta) * (1 - Math.exp(-k * T)) / k;
    w = Math.max(w, 1e-6);
    // Panels of 16-point Gauss-Legendre: geometric near 0, width-capped through the body of the
    // integrand, then coarser once the (exponentially decaying) tail is negligible. Stop when
    // |phi(u - i/2)| / (u^2 + 1/4) < 1e-16.
    const core = 6 / Math.sqrt(w);
    let cap = Math.max(2, 1.2 / Math.sqrt(w));
    const mag = x => { const r = hestonPhi([x], T, p); return Math.hypot(r.re[0], r.im[0]) / (x * x + 0.25); };
    const u = [], wt = [];
    let a = 0, b = 0.25;
    for (let guard = 0; guard < 400; guard++) {
      b = Math.min(b, a + cap);
      const h = 0.5 * (b - a), m = 0.5 * (a + b);
      for (let i = 0; i < 16; i++) { u.push(m + h * GLX[i]); wt.push(h * GLW[i]); }
      a = b; b = 2 * b;
      if (a < core) continue;
      const g = mag(a);
      if (!(g > 1e-16) || a > 30000) break;
      if (g < 1e-11) cap *= 2;
    }
    return { u, wt };
  }

  // phi(u - i/2) for an array of real u. Returns {re, im}.
  function hestonPhi(us, T, p) {
    const { v0, theta, kappa, xi, rho } = p, xi2 = xi * xi, n = us.length;
    const re = new Float64Array(n), im = new Float64Array(n);
    const br = kappa - 0.5 * rho * xi;
    for (let j = 0; j < n; j++) {
      const u = us[j];
      const bi = -rho * xi * u;                          // beta = kappa - rho*xi*i*z
      const d2r = br * br - bi * bi + xi2 * (u * u + 0.25), d2i = 2 * br * bi;
      const mod = Math.hypot(d2r, d2i);                  // d = sqrt(d2), principal branch
      let dr = Math.sqrt(0.5 * (mod + d2r)), di = Math.sqrt(Math.max(0, 0.5 * (mod - d2r)));
      if (d2i < 0) di = -di;
      const nr = br - dr, ni = bi - di, pr = br + dr, pi = bi + di; // beta -/+ d
      const pm = pr * pr + pi * pi;
      const gr = (nr * pr + ni * pi) / pm, gi = (ni * pr - nr * pi) / pm; // g = (beta-d)/(beta+d)
      const eMag = Math.exp(-dr * T), er = eMag * Math.cos(-di * T), ei = eMag * Math.sin(-di * T); // e^{-dT}
      const ger = gr * er - gi * ei, gei = gr * ei + gi * er;
      const ar = 1 - ger, ai = -gei;                     // 1 - g e
      const cr = 1 - gr, ci = -gi;                       // 1 - g
      const cm = cr * cr + ci * ci;
      const qr = (ar * cr + ai * ci) / cm, qi = (ai * cr - ar * ci) / cm; // (1-ge)/(1-g)
      const lr = Math.log(Math.hypot(qr, qi)), li = Math.atan2(qi, qr);
      const kt = kappa * theta / xi2;
      const Cr = kt * (nr * T - 2 * lr), Ci = kt * (ni * T - 2 * li);
      const fr = 1 - er, fi = -ei, am = ar * ar + ai * ai;
      const hr = (fr * ar + fi * ai) / am, hi = (fi * ar - fr * ai) / am; // (1-e)/(1-ge)
      const Dr = (nr * hr - ni * hi) / xi2, Di = (nr * hi + ni * hr) / xi2;
      const er2 = Cr + Dr * v0, ei2 = Ci + Di * v0, mag = Math.exp(er2);
      re[j] = mag * Math.cos(ei2); im[j] = mag * Math.sin(ei2);
    }
    return { re, im };
  }

  // Price several strikes of one expiry under one parameter set (CF computed once).
  function hestonSlice(F, D, T, Ks, isCalls, p) {
    const nd = hestonNodes(T, p), ph = hestonPhi(nd.u, T, p), out = new Array(Ks.length);
    for (let i = 0; i < Ks.length; i++) {
      const K = Ks[i], x = Math.log(F / K);
      let I = 0;
      for (let j = 0; j < nd.u.length; j++) {
        const u = nd.u[j], ux = u * x;
        I += nd.wt[j] * (Math.cos(ux) * ph.re[j] - Math.sin(ux) * ph.im[j]) / (u * u + 0.25);
      }
      const call = D * (F - Math.sqrt(F * K) / Math.PI * I);
      out[i] = isCalls[i] ? call : call - D * (F - K);
    }
    return out;
  }
  const hestonPrice = (F, K, T, D, isCall, p) => hestonSlice(F, D, T, [K], [isCall], p)[0];

  /* Model registry. `sigma` is the model's volatility input that we back out per quote:
   *   bs     : the Black-Scholes volatility
   *   merton : the diffusion volatility, with jump intensity/size calibrated across the chain
   *   heston : the variance level (v0 = theta = sigma^2), with kappa / xi / rho calibrated */
  const MODELS = {
    bs: {
      label: 'Black-Scholes',
      price: (F, K, T, D, c, s) => black(F, K, s * s * T, D, c),
    },
    merton: {
      label: 'Merton jump diffusion',
      price: (F, K, T, D, c, s, p) => mertonPrice(F, K, T, D, c, s, p.lambda, p.muJ, p.deltaJ),
    },
    heston: {
      label: 'Heston stochastic volatility',
      price: (F, K, T, D, c, s, p) => hestonPrice(F, K, T, D, c, { v0: s * s, theta: s * s, kappa: p.kappa, xi: p.xi, rho: p.rho }),
    },
  };

  function modelImpliedVol(model, params, price, F, K, T, D, isCall, guess) {
    if (model === 'bs') return bsImpliedVol(price, F, K, T, D, isCall);
    const pf = MODELS[model].price;
    const f = s => pf(F, K, T, D, isCall, s, params) - price;
    const g = clamp(guess || 0.3, 0.02, 3);
    let lo = Math.max(0.003, g * 0.6), hi = Math.min(5, g * 1.5), flo = f(lo), fhi = f(hi), n = 0;
    while (flo > 0 && lo > 0.0031 && n++ < 8) { hi = lo; fhi = flo; lo = Math.max(0.003, lo * 0.45); flo = f(lo); }
    n = 0;
    while (fhi < 0 && hi < 4.99 && n++ < 8) { lo = hi; flo = fhi; hi = Math.min(5, hi * 1.7); fhi = f(hi); }
    if (!(flo <= 0 && fhi >= 0)) return NaN;
    return brent(f, lo, hi, 1e-7, flo, fhi);
  }

  /* ------------------------------------------------------------------ *
   *  Dates, rates                                                       *
   * ------------------------------------------------------------------ */

  // UTC ms for a wall-clock time in America/New_York (DST-aware).
  function nyOffsetMin(utcMs) {
    try {
      const f = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      });
      const o = {};
      for (const x of f.formatToParts(new Date(utcMs))) o[x.type] = +x.value;
      return (Date.UTC(o.year, o.month - 1, o.day, o.hour % 24, o.minute, o.second) - utcMs) / 6e4;
    } catch (e) { // fallback: US rule, 2nd Sunday Mar - 1st Sunday Nov
      const d = new Date(utcMs), y = d.getUTCFullYear();
      const nthSun = (m, nth) => { const f = new Date(Date.UTC(y, m, 1)).getUTCDay(); return 1 + ((7 - f) % 7) + 7 * (nth - 1); };
      const s = Date.UTC(y, 2, nthSun(2, 2), 7), e2 = Date.UTC(y, 10, nthSun(10, 1), 6);
      return utcMs >= s && utcMs < e2 ? -240 : -300;
    }
  }
  function nyToUtc(y, mo, d, h, mi, s) {
    const naive = Date.UTC(y, mo - 1, d, h, mi || 0, s || 0);
    let t = naive + 300 * 6e4;
    for (let i = 0; i < 3; i++) t = naive - nyOffsetMin(t) * 6e4;
    return t;
  }
  function parseNyTime(str) { // "YYYY-MM-DD HH:MM:SS" (ET) or ISO with offset
    if (!str) return NaN;
    const s = String(str).trim();
    if (/[zZ]|[+-]\d\d:?\d\d$/.test(s) && s.includes('T')) return Date.parse(s);
    const m = s.match(/^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d))?/);
    if (!m) return NaN;
    return nyToUtc(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0));
  }
  function expiryUtc(dateStr) { // options stop trading 4:00 pm ET on expiration day
    const m = String(dateStr).match(/^(\d{4})-(\d\d)-(\d\d)/);
    return m ? nyToUtc(+m[1], +m[2], +m[3], 16, 0, 0) : NaN;
  }

  const DEFAULT_RATE = 0.043; // fallback: ~3M T-bill (Dec 2026) if the Treasury curve is unavailable
  function makeRateFn(rates) {
    const pts = (rates && Array.isArray(rates.points) ? rates.points : [])
      .filter(p => isFinite(p[0]) && isFinite(p[1]) && p[0] > 0).sort((a, b) => a[0] - b[0]);
    if (!pts.length) return () => DEFAULT_RATE;
    return T => {
      if (T <= pts[0][0]) return pts[0][1];
      for (let i = 1; i < pts.length; i++) {
        if (T <= pts[i][0]) {
          const [t0, r0] = pts[i - 1], [t1, r1] = pts[i];
          return r0 + (r1 - r0) * (T - t0) / (t1 - t0);
        }
      }
      return pts[pts.length - 1][1];
    };
  }

  /* ------------------------------------------------------------------ *
   *  Data parsing                                                       *
   * ------------------------------------------------------------------ */

  const num = v => { const x = typeof v === 'string' ? parseFloat(v.replace(/,/g, '')) : +v; return isFinite(x) ? x : 0; };

  // Cboe delayed-quotes JSON (cdn.cboe.com/api/global/delayed_quotes/options/XXX.json) -> normalised chain
  function parseCboe(json, ticker) {
    const d = (json && json.data) || json || {};
    const opts = d.options || [];
    const quotes = [];
    const root = String(ticker || d.symbol || '').toUpperCase().replace(/^_/, '');
    for (const o of opts) {
      const sym = String(o.option || o.symbol || '').replace(/\s+/g, '');
      const m = sym.match(/^([A-Z.]+?)(\d{6})([CP])(\d{8})$/);
      if (!m) continue;
      if (root && m[1] !== root) continue; // skip adjusted / non-standard deliverables
      const y = m[2];
      quotes.push([`20${y.slice(0, 2)}-${y.slice(2, 4)}-${y.slice(4, 6)}`, m[3], parseInt(m[4], 10) / 1000,
        num(o.bid), num(o.ask), num(o.volume), num(o.open_interest), num(o.last_trade_price)]);
    }
    return {
      ticker: root,
      spot: num(d.current_price) || num(d.close) || num(d.prev_day_close),
      asOf: json.timestamp || d.last_trade_time || '',
      source: 'Cboe delayed quotes',
      quotes,
    };
  }

  /* ------------------------------------------------------------------ *
   *  SVI                                                                *
   * ------------------------------------------------------------------ */

  const sviW = (p, k) => { const y = k - p.m; return p.a + p.b * (p.rho * y + Math.sqrt(y * y + p.s * p.s)); };
  const sviW1 = (p, k) => { const y = k - p.m; return p.b * (p.rho + y / Math.sqrt(y * y + p.s * p.s)); };
  const sviW2 = (p, k) => { const y = k - p.m, r = y * y + p.s * p.s; return p.b * p.s * p.s / (r * Math.sqrt(r)); };
  // Gatheral's density condition: g(k) >= 0  <=>  no butterfly arbitrage in the slice.
  function sviG(p, k) {
    const w = sviW(p, k), w1 = sviW1(p, k), w2 = sviW2(p, k);
    if (!(w > 0)) return -1;
    const t = 1 - k * w1 / (2 * w);
    return t * t - (w1 * w1 / 4) * (1 / w + 0.25) + w2 / 2;
  }

  // Map an unconstrained vector q -> SVI params satisfying b>=0, |rho|<1, min w >= 0, Lee wing bound b(1+|rho|) <= 2.
  function sviFromQ(q, ctx) {
    const rho = 0.995 * Math.tanh(q[1]);
    const b = (2 / (1 + Math.abs(rho))) * sigmoid(q[2]);
    const m = ctx.mLo + (ctx.mHi - ctx.mLo) * sigmoid(q[3]);
    const s = Math.exp(ctx.lsLo + (ctx.lsHi - ctx.lsLo) * sigmoid(q[4]));
    const wmin = ctx.wCap * sigmoid(q[0]);
    return { a: wmin - b * s * Math.sqrt(1 - rho * rho), b, rho, m, s };
  }
  function qFromSvi(p, ctx) {
    const lp = x => logit(clamp(x, 1e-6, 1 - 1e-6));
    const wmin = p.a + p.b * p.s * Math.sqrt(1 - p.rho * p.rho);
    return [lp(wmin / ctx.wCap), Math.atanh(clamp(p.rho / 0.995, -0.999, 0.999)),
      lp(p.b * (1 + Math.abs(p.rho)) / 2), lp((p.m - ctx.mLo) / (ctx.mHi - ctx.mLo)),
      lp((Math.log(p.s) - ctx.lsLo) / (ctx.lsHi - ctx.lsLo))];
  }

  /* Fit one expiry. pts: [{k, sig, wt}], T. prev: previous (shorter) slice params for the calendar penalty.
   * enforceButterfly: add Gatheral g(k) >= 0 penalty (meaningful for Black-Scholes total variance). */
  function fitSviSlice(pts, T, prev, prevT, gridK, enforceButterfly, prevRange, robust) {
    const ks = pts.map(p => p.k), kmin = Math.min(...ks), kmax = Math.max(...ks);
    // Calendar penalty only where the previous slice is backed by its own quotes (its extrapolated
    // wings are not evidence); the final grid check covers the rest.
    const calK = prev ? gridK.filter(k => !prevRange || (k >= prevRange[0] - 0.05 && k <= prevRange[1] + 0.05)) : [];
    const ws = pts.map(p => p.sig * p.sig * T);
    // ATM total variance from the quotes nearest k = 0
    const near = pts.slice().sort((a, b) => Math.abs(a.k) - Math.abs(b.k)).slice(0, 3);
    const wAtm = median(near.map(p => p.sig * p.sig * T));
    const sAtm = Math.sqrt(wAtm / T);
    // The smile's vertex m is kept inside the quoted range: with m outside it, flat data can be fit by
    // an arbitrary hockey-stick whose unobserved wing then explodes.
    const ctx = {
      mLo: kmin, mHi: kmax, lsLo: Math.log(Math.max(1e-3, 0.02 * (kmax - kmin))), lsHi: Math.log(3),
      wCap: Math.max(...ws) * 1.5,
    };
    const W = pts.reduce((s, p) => s + p.wt, 0);
    const pen = gridK;
    const obj = q => {
      const p = sviFromQ(q, ctx);
      let e = 0;
      for (let i = 0; i < pts.length; i++) {
        const w = sviW(p, pts[i].k);
        const r = Math.sqrt(Math.max(w, 1e-12) / T) - pts[i].sig, z2 = pts[i].wt * r * r;
        e += robust ? 4 * Math.log(1 + z2 / 4) : z2; // Cauchy loss (c = 2 bid/ask half-widths) on the first pass
      }
      e /= W;
      let pb = 0, pc = 0;
      if (enforceButterfly) for (let j = 0; j < pen.length; j++) { const g = sviG(p, pen[j]); if (g < 0) pb += g * g; }
      for (let j = 0; j < calK.length; j++) {
        const dv = sviW(prev, calK[j]) - sviW(p, calK[j]);
        if (dv > 0) { const v = dv / (2 * sAtm * T); pc += v * v; }
      }
      return e + 10 * pb / pen.length + 50 * pc / Math.max(1, calK.length);
    };
    const starts = [];
    for (const rho of [-0.6, -0.2, 0.3]) for (const sm of [0.4, 1.5]) {
      const s = clamp(sm * Math.sqrt(wAtm), Math.exp(ctx.lsLo) * 1.01, 2), b = clamp(0.6 * Math.sqrt(wAtm), 1e-4, 1.5);
      starts.push({ a: wAtm * 0.95 - b * s * Math.sqrt(1 - rho * rho), b, rho, m: clamp(0, kmin, kmax), s });
    }
    if (prev && prevT) { // previous slice scaled to this maturity is often a great start
      starts.push({ a: prev.a * T / prevT, b: prev.b * T / prevT, rho: prev.rho, m: clamp(prev.m, kmin, kmax), s: prev.s });
    }
    let best = null;
    for (const st of starts) {
      let q0 = qFromSvi(st, ctx);
      if (q0.some(v => !isFinite(v))) continue;
      let r = nelderMead(obj, q0, [0.5, 0.5, 0.5, 0.5, 0.5], 700, 1e-12);
      r = nelderMead(obj, r.x, [0.2, 0.2, 0.2, 0.2, 0.2], 500, 1e-13); // restart polish
      if (!best || r.f < best.f) best = r;
    }
    const p = sviFromQ(best.x, ctx);
    const resid = pts.map(pt => Math.sqrt(Math.max(sviW(p, pt.k), 1e-12) / T) - pt.sig);
    return { p, resid, obj: best.f, range: [kmin, kmax] };
  }

  /* ------------------------------------------------------------------ *
   *  Model calibration (Merton / Heston) to market prices               *
   * ------------------------------------------------------------------ */

  function pickCalibrationSet(slices, maxSlices, perSlice) {
    const n = slices.length, chosen = [];
    const idx = n <= maxSlices ? slices.map((s, i) => i)
      : Array.from({ length: maxSlices }, (_, i) => Math.round(i * (n - 1) / (maxSlices - 1)));
    for (const i of [...new Set(idx)]) {
      const qs = slices[i].quotes.slice().sort((a, b) => a.k - b.k);
      const m = Math.min(perSlice, qs.length), sel = [];
      for (let j = 0; j < m; j++) sel.push(qs[Math.round(j * (qs.length - 1) / Math.max(1, m - 1))]);
      chosen.push({ T: slices[i].T, F: slices[i].F, D: slices[i].D, quotes: [...new Set(sel)] });
    }
    return chosen;
  }

  const MERTON_BOUNDS = { sigma: [0.02, 1.5], lambda: [0.01, 3], muJ: [-0.6, 0.3], deltaJ: [0.02, 0.6] };
  const HESTON_BOUNDS = { v0: [0.002, 1.5], theta: [0.002, 1.5], kappa: [0.1, 10], xi: [0.05, 3], rho: [-0.98, 0.6] };

  function calibrate(model, calSet, atmShort, atmLong) {
    const bounds = model === 'merton' ? MERTON_BOUNDS : HESTON_BOUNDS;
    const keys = Object.keys(bounds);
    const toP = q => { const o = {}; keys.forEach((k, i) => { const [lo, hi] = bounds[k]; o[k] = lo + (hi - lo) * sigmoid(q[i]); }); return o; };
    const toQ = o => keys.map(k => { const [lo, hi] = bounds[k]; return logit(clamp((o[k] - lo) / (hi - lo), 1e-4, 1 - 1e-4)); });
    let nq = 0;
    calSet.forEach(s => { nq += s.quotes.length; });
    const obj = q => {
      const p = toP(q);
      let e = 0;
      for (const s of calSet) {
        const Ks = s.quotes.map(x => x.K), cs = s.quotes.map(x => x.isCall);
        const prices = model === 'merton'
          ? s.quotes.map(x => mertonPrice(s.F, x.K, s.T, s.D, x.isCall, p.sigma, p.lambda, p.muJ, p.deltaJ))
          : hestonSlice(s.F, s.D, s.T, Ks, cs, p);
        for (let i = 0; i < s.quotes.length; i++) {
          const x = s.quotes[i];
          let r = (prices[i] - x.mid) / Math.max(x.vega, 1e-4 * s.F * Math.sqrt(s.T));
          if (!isFinite(r)) r = 1;
          r = clamp(r, -0.5, 0.5);
          e += r * r;
        }
      }
      return e / nq;
    };
    const starts = model === 'merton'
      ? [{ sigma: atmLong * 0.85, lambda: 0.3, muJ: -0.12, deltaJ: 0.15 },
        { sigma: atmLong * 0.7, lambda: 0.8, muJ: -0.06, deltaJ: 0.1 }]
      : [{ v0: atmShort * atmShort, theta: atmLong * atmLong, kappa: 2, xi: 0.8, rho: -0.6 },
        { v0: atmShort * atmShort, theta: atmLong * atmLong, kappa: 1, xi: 0.5, rho: -0.3 }];
    let best = null;
    for (const st of starts) {
      let r = nelderMead(obj, toQ(st), keys.map(() => 0.6), model === 'merton' ? 500 : 450, 1e-10);
      r = nelderMead(obj, r.x, keys.map(() => 0.25), 300, 1e-11);
      if (!best || r.f < best.f) best = r;
    }
    return { params: toP(best.x), rmse: Math.sqrt(best.f) };
  }

  /* ------------------------------------------------------------------ *
   *  Arbitrage repair helpers (normalised undiscounted call prices)     *
   * ------------------------------------------------------------------ */

  // Greatest convex minorant of points (x_j, y_j), evaluated back at x_j.
  function convexMinorant(xs, ys) {
    const H = [];
    for (let i = 0; i < xs.length; i++) {
      while (H.length >= 2) {
        const a = H[H.length - 2], b = H[H.length - 1];
        if ((ys[b] - ys[a]) * (xs[i] - xs[a]) >= (ys[i] - ys[a]) * (xs[b] - xs[a])) H.pop(); else break;
      }
      H.push(i);
    }
    const out = ys.slice();
    for (let h = 0; h < H.length - 1; h++) {
      const a = H[h], b = H[h + 1];
      for (let i = a + 1; i < b; i++) out[i] = ys[a] + (ys[b] - ys[a]) * (xs[i] - xs[a]) / (xs[b] - xs[a]);
    }
    return out;
  }

  function butterflyViolations(Ks, cs, tol) {
    let n = 0, worst = 0;
    for (let j = 1; j < Ks.length - 1; j++) {
      const s1 = (cs[j] - cs[j - 1]) / (Ks[j] - Ks[j - 1]), s2 = (cs[j + 1] - cs[j]) / (Ks[j + 1] - Ks[j]);
      const v = s1 - s2;
      if (v > tol) { n++; worst = Math.max(worst, v); }
    }
    return { n, worst };
  }

  /* ------------------------------------------------------------------ *
   *  Main pipeline                                                      *
   * ------------------------------------------------------------------ */

  const DEFAULTS = {
    model: 'bs',
    minDays: 7,          // skip expiries closer than this (0DTE / weekly noise)
    maxYears: 3,
    maxRelSpread: 0.5,   // (ask - bid) / mid
    minMid: 0.05,        // $; sub-nickel quotes are tick-size noise
    minQuotesPerSlice: 6,
    nK: 61,              // strike columns in the rendered surface
    nT: 40,              // extra time rows (expiry dates are always included)
  };

  function buildSurface(chain, rates, options) {
    const o = Object.assign({}, DEFAULTS, options || {});
    const progress = o.onProgress || (() => {});
    const model = MODELS[o.model] ? o.model : 'bs';
    const t0 = Date.now();
    const notes = [];
    const rateFn = makeRateFn(rates);

    /* ---------- Step 1: gather and filter quotes ---------- */
    progress('Filtering quotes', 0.05);
    const asOf = parseNyTime(chain.asOf) || Date.now();
    const S = +chain.spot;
    if (!(S > 0)) throw new Error('The data feed did not include a valid stock price.');
    const raw = chain.quotes || [];
    let validBA = 0;
    for (const q of raw) if (q[3] > 0 && q[4] > q[3]) validBA++;
    const useLast = raw.length > 0 && validBA < 0.05 * raw.length;
    if (useLast) notes.push('Bid/ask quotes were empty (market closed?), so last-trade prices were used as mids.');

    const byExp = new Map();
    for (const q of raw) {
      const [exp, cp, K, bid, ask, vol, oi, last] = q;
      if (!(K > 0)) continue;
      if (!byExp.has(exp)) byExp.set(exp, { calls: new Map(), puts: new Map() });
      let mid, spread;
      if (useLast) { if (!(last > 0)) continue; mid = last; spread = 0.1 * last; }
      else { if (!(bid > 0) || !(ask > bid)) continue; mid = 0.5 * (bid + ask); spread = ask - bid; }
      const rec = { K, bid, ask, mid, spread, vol: vol || 0, oi: oi || 0 };
      (cp === 'C' ? byExp.get(exp).calls : byExp.get(exp).puts).set(K, rec);
    }

    const stats = { raw: raw.length, expiriesRaw: byExp.size, droppedShort: 0, otm: 0, kept: 0, ivFail: 0, outliers: 0 };
    let slices = [];
    for (const [exp, g] of byExp) {
      const T = (expiryUtc(exp) - asOf) / YEAR_MS;
      if (!(T > o.minDays / 365) || T > o.maxYears) { stats.droppedShort += g.calls.size + g.puts.size; continue; }
      const r = rateFn(T), D = Math.exp(-r * T);
      // Implied forward from put-call parity on the most at-the-money strikes: F = K + (C - P) / D
      const pairs = [];
      for (const [K, c] of g.calls) { const p = g.puts.get(K); if (p) pairs.push({ K, diff: c.mid - p.mid }); }
      let F = S * Math.exp(r * T);
      if (pairs.length >= 2) {
        pairs.sort((a, b) => Math.abs(a.diff) - Math.abs(b.diff));
        const Fs = pairs.slice(0, 6).map(p => p.K + p.diff / D);
        const Fm = median(Fs);
        if (isFinite(Fm) && Math.abs(Math.log(Fm / F)) < 0.15) F = Fm;
      }
      // Keep OTM options only: puts below the forward, calls at/above it (drops deep ITM).
      const qs = [];
      const consider = (rec, isCall) => {
        if ((isCall && rec.K < F) || (!isCall && rec.K >= F)) return;
        stats.otm++;
        if (rec.mid < o.minMid) return;
        if (!useLast && rec.spread / rec.mid > o.maxRelSpread) return;
        if (!(rec.vol > 0 || rec.oi > 0)) return;
        if (rec.mid >= (isCall ? D * F : D * rec.K)) return;
        qs.push({ K: rec.K, isCall, mid: rec.mid, bid: rec.bid, ask: rec.ask, spread: rec.spread });
      };
      for (const c of g.calls.values()) consider(c, true);
      for (const p of g.puts.values()) consider(p, false);
      qs.sort((a, b) => a.K - b.K);
      slices.push({ exp, T, r, D, F, quotes: qs });
    }
    slices.sort((a, b) => a.T - b.T);

    /* ---------- Step 2a: Black-Scholes IV for every quote (needed for weights / calibration) ---------- */
    progress('Backing out Black-Scholes implied volatility', 0.15);
    for (const s of slices) {
      const keep = [];
      for (const q of s.quotes) {
        q.k = Math.log(q.K / s.F);
        q.iv = bsImpliedVol(q.mid, s.F, q.K, s.T, s.D, q.isCall);
        if (!isFinite(q.iv) || q.iv < 0.01 || q.iv > 4) { stats.ivFail++; continue; }
        q.vega = blackVega(s.F, q.K, s.T, q.iv, s.D);
        const ivA = useLast ? NaN : bsImpliedVol(q.ask, s.F, q.K, s.T, s.D, q.isCall);
        const ivB = useLast ? NaN : bsImpliedVol(q.bid, s.F, q.K, s.T, s.D, q.isCall);
        const halfSpread = isFinite(ivA) && isFinite(ivB) ? 0.5 * (ivA - ivB) : 0.5 * q.spread / Math.max(q.vega, 1e-9);
        q.ivHalf = clamp(isFinite(halfSpread) ? halfSpread : 0.02, 0.0025, 0.2);
        keep.push(q);
      }
      s.quotes = keep;
    }
    slices = slices.filter(s => s.quotes.length >= o.minQuotesPerSlice
      && s.quotes.some(q => q.k < 0) && s.quotes.some(q => q.k > 0));
    if (slices.length < 2) throw new Error('Not enough liquid option quotes to build a surface right now.');

    const atmOf = s => median(s.quotes.slice().sort((a, b) => Math.abs(a.k) - Math.abs(b.k)).slice(0, 3).map(q => q.iv));
    const atmShort = atmOf(slices[0]);
    const atmLong = atmOf(slices[Math.min(slices.length - 1, slices.findIndex(s => s.T >= 0.5) >= 0 ? slices.findIndex(s => s.T >= 0.5) : slices.length - 1)]);

    /* ---------- Step 2b: model-specific implied volatility ---------- */
    let params = null, calRmse = null;
    if (model !== 'bs') {
      progress(`Calibrating ${MODELS[model].label} parameters`, 0.22);
      const cal = calibrate(model, pickCalibrationSet(slices, 8, 14), atmShort, atmLong);
      params = cal.params; calRmse = cal.rmse;
      progress(`Backing out ${MODELS[model].label} volatility for each quote`, 0.45);
      let done = 0, total = slices.reduce((a, s) => a + s.quotes.length, 0);
      for (const s of slices) {
        const keep = [];
        for (const q of s.quotes) {
          const v = modelImpliedVol(model, params, q.mid, s.F, q.K, s.T, s.D, q.isCall, q.iv);
          done++;
          if (!isFinite(v) || v < 0.003 || v > 4.9) { stats.ivFail++; continue; }
          // scale the bid/ask half-width into this model's vol units (local sensitivity ratio)
          q.ivHalf = clamp(q.ivHalf * (v / q.iv), 0.0025, 0.2);
          q.sig = v; keep.push(q);
        }
        s.quotes = keep;
        progress(`Backing out ${MODELS[model].label} volatility for each quote`, 0.45 + 0.25 * done / total);
      }
      slices = slices.filter(s => s.quotes.length >= o.minQuotesPerSlice
        && s.quotes.some(q => q.k < 0) && s.quotes.some(q => q.k > 0));
      if (slices.length < 2) throw new Error('Too few quotes could be inverted under this model.');
    } else {
      for (const s of slices) for (const q of s.quotes) q.sig = q.iv;
    }
    stats.kept = slices.reduce((a, s) => a + s.quotes.length, 0);

    /* ---------- Display range in forward log-moneyness k = ln(K/F) ---------- */
    const longer = slices.filter(s => s.T >= 0.2);
    const base = longer.length >= 2 ? longer : slices;
    let kLo = median(base.map(s => s.quotes[0].k)), kHi = median(base.map(s => s.quotes[s.quotes.length - 1].k));
    kLo = clamp(kLo, -1.2, -0.08); kHi = clamp(kHi, 0.06, 0.8);
    const penK = Array.from({ length: 41 }, (_, i) => (kLo - 0.15) + (kHi - kLo + 0.3) * i / 40);

    /* ---------- Step 3: SVI smile per expiry (+ calendar penalty vs previous slice) ---------- */
    let prev = null, prevT = null, prevRange = null;
    slices.forEach((s, si) => {
      progress(`Fitting SVI smile ${si + 1} of ${slices.length}`, 0.72 + 0.12 * si / slices.length);
      let pts = s.quotes.map(q => ({ k: q.k, sig: q.sig, wt: 1 / (q.ivHalf * q.ivHalf), q }));
      const gridK = penK.concat(pts.map(p => p.k));
      let fit = fitSviSlice(pts, s.T, prev, prevT, gridK, model === 'bs', prevRange, true);
      // robust pass: drop quotes far from the smooth smile (bad prints), then refit
      const absR = fit.resid.map(Math.abs), mad = median(absR) * 1.4826;
      const bad = pts.map((p, i) => absR[i] > Math.max(4 * mad, 2.5 * p.q.ivHalf, 0.01));
      const nBad = bad.filter(Boolean).length;
      if (nBad > 0 && nBad <= 0.25 * pts.length && pts.length - nBad >= o.minQuotesPerSlice) {
        pts.forEach((p, i) => { if (bad[i]) p.q.outlier = true; });
        stats.outliers += nBad;
        pts = pts.filter((p, i) => !bad[i]);
      }
      fit = fitSviSlice(pts, s.T, prev, prevT, penK.concat(pts.map(p => p.k)), model === 'bs', prevRange, false);
      s.svi = fit.p;
      s.rmse = Math.sqrt(fit.resid.reduce((a, r) => a + r * r, 0) / fit.resid.length);
      s.nFit = pts.length;
      s.atm = Math.sqrt(Math.max(sviW(fit.p, 0), 0) / s.T);
      prev = fit.p; prevT = s.T; prevRange = fit.range;
    });

    /* ---------- Step 4: total-variance interpolation across expiries at constant k ---------- */
    progress('Interpolating total variance across expiries', 0.86);
    const Ts = slices.map(s => s.T);
    const wAt = (k, T) => {
      let i = 1;
      while (i < slices.length - 1 && Ts[i] < T) i++;
      const a = slices[i - 1], b = slices[i];
      const x = clamp((T - a.T) / (b.T - a.T), 0, 1);
      return Math.max(0, (1 - x) * sviW(a.svi, k) + x * sviW(b.svi, k));
    };
    const fwdAt = T => { // log-linear forward between expiries
      let i = 1;
      while (i < slices.length - 1 && Ts[i] < T) i++;
      const a = slices[i - 1], b = slices[i], x = clamp((T - a.T) / (b.T - a.T), 0, 1);
      return Math.exp((1 - x) * Math.log(a.F) + x * Math.log(b.F));
    };
    // Rows: every expiry, plus evenly spaced fill-in times
    const T0 = Ts[0], T1 = Ts[Ts.length - 1];
    let rows = Ts.slice();
    for (let i = 0; i <= o.nT; i++) {
      const t = T0 + (T1 - T0) * i / o.nT;
      if (rows.every(x => Math.abs(x - t) > 0.35 * (T1 - T0) / o.nT)) rows.push(t);
    }
    rows.sort((a, b) => a - b);
    const kGrid = Array.from({ length: o.nK }, (_, j) => kLo + (kHi - kLo) * j / (o.nK - 1));
    const sig = rows.map(T => kGrid.map(k => Math.sqrt(wAt(k, T) / T)));

    /* ---------- Step 5: no-arbitrage check & repair (model-free, on call prices) ---------- */
    progress('Checking butterfly and calendar arbitrage', 0.9);
    const Kn = kGrid.map(k => Math.exp(k)); // normalised strikes K/F
    const priceN = (i, j, s) => model === 'bs' ? black(1, Kn[j], s * s * rows[i], 1, true)
      : MODELS[model].price(1, Kn[j], rows[i], 1, true, s, params);
    let C = rows.map((T, i) => kGrid.map((k, j) => priceN(i, j, sig[i][j])));
    const C0 = C.map(r => r.slice());
    const TOL_B = 2e-6, TOL_C = 1e-9;
    const countArb = M => {
      let bf = 0, bfWorst = 0, cal = 0, calWorst = 0;
      M.forEach(row => { const v = butterflyViolations(Kn, row, TOL_B); bf += v.n; bfWorst = Math.max(bfWorst, v.worst); });
      for (let i = 1; i < M.length; i++) for (let j = 0; j < Kn.length; j++) {
        const d = M[i - 1][j] - M[i][j];
        if (d > TOL_C) { cal++; calWorst = Math.max(calWorst, d); }
      }
      return { butterfly: bf, butterflyWorst: bfWorst, calendar: cal, calendarWorst: calWorst };
    };
    const before = countArb(C);
    for (let it = 0; it < 25; it++) {
      let changed = false;
      for (let i = 1; i < C.length; i++) for (let j = 0; j < Kn.length; j++) {
        if (C[i][j] < C[i - 1][j]) { C[i][j] = C[i - 1][j]; changed = true; }
      }
      for (let i = 0; i < C.length; i++) {
        const v = butterflyViolations(Kn, C[i], TOL_B * 0.5);
        if (v.n) {
          const lb = Kn.map(K => Math.max(1 - K, 0));
          C[i] = convexMinorant(Kn, C[i]).map((c, j) => Math.max(c, lb[j] + 1e-14));
          changed = true;
        }
      }
      if (!changed) break;
    }
    const after = countArb(C);
    const sigOrig = sig.map(r => r.slice());
    let repaired = 0;
    for (let i = 0; i < rows.length; i++) for (let j = 0; j < Kn.length; j++) {
      if (Math.abs(C[i][j] - C0[i][j]) > 1e-12) {
        repaired++;
        const isCall = Kn[j] >= 1, px = isCall ? C[i][j] : C[i][j] - (1 - Kn[j]); // invert the OTM side
        const v = modelImpliedVol(model, params, px, 1, Kn[j], rows[i], 1, isCall, sig[i][j]);
        if (isFinite(v)) sig[i][j] = v;
      }
    }
    // Continuous-slice diagnostics: SVI density (BS only) and calendar ordering of fitted slices
    let minG = Infinity, minCalGap = Infinity;
    const fineK = Array.from({ length: 201 }, (_, i) => kLo - 0.1 + (kHi - kLo + 0.2) * i / 200);
    slices.forEach((s, i) => {
      for (const k of fineK) {
        if (model === 'bs') minG = Math.min(minG, sviG(s.svi, k));
        if (i > 0) minCalGap = Math.min(minCalGap, sviW(s.svi, k) - sviW(slices[i - 1].svi, k));
      }
    });

    progress('Rendering', 0.97);
    const Fr = rows.map(fwdAt);

    // "Quoted range" view: each row spans the strikes actually quoted around that maturity (interpolated
    // between expiries, widened by half a standard deviation, never narrower than a shorter row), so the
    // default picture is not dominated by extrapolated wings. Any arbitrage repair made on the full grid is
    // carried over as an interpolated correction.
    const sRange = slices.map(s => {
      const ks = s.quotes.filter(q => !q.outlier).map(q => q.k);
      return [Math.min(...ks), Math.max(...ks)];
    });
    const interp1 = (xs, ys, x) => {
      if (x <= xs[0]) return ys[0];
      if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
      let i = 1; while (xs[i] < x) i++;
      return ys[i - 1] + (ys[i] - ys[i - 1]) * (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
    };
    let runLo = Infinity, runHi = -Infinity;
    const fanK = [], fanKK = [], fanSig = [];
    rows.forEach((T, i) => {
      let j = 1;
      while (j < slices.length - 1 && Ts[j] < T) j++;
      const x = clamp((T - Ts[j - 1]) / (Ts[j] - Ts[j - 1]), 0, 1);
      const sd = Math.sqrt(Math.max(wAt(0, T), 1e-8));
      let lo = (1 - x) * sRange[j - 1][0] + x * sRange[j][0] - 0.5 * sd;
      let hi = (1 - x) * sRange[j - 1][1] + x * sRange[j][1] + 0.5 * sd;
      runLo = Math.min(runLo, lo); runHi = Math.max(runHi, hi);
      lo = clamp(runLo, kLo, kHi - 0.02); hi = clamp(runHi, lo + 0.02, kHi);
      const corr = sig[i].map((v, c) => v - sigOrig[i][c]);
      const kk = kGrid.map((_, c) => lo + (hi - lo) * c / (o.nK - 1));
      fanK.push(kk);
      fanKK.push(kk.map(k => Fr[i] * Math.exp(k)));
      fanSig.push(kk.map(k => Math.sqrt(wAt(k, T) / T) + interp1(kGrid, corr, k)));
    });
    const result = {
      ticker: chain.ticker, model, modelLabel: MODELS[model].label,
      spot: S, asOf: chain.asOf, asOfUtc: asOf, source: chain.source,
      params, calRmse,
      surface: {
        T: rows, days: rows.map(T => Math.round(T * 365)),
        k: kGrid, F: Fr,
        K: rows.map((T, i) => kGrid.map(k => Fr[i] * Math.exp(k))),
        sigma: sig,
        quoted: { k: fanK, K: fanKK, sigma: fanSig },
      },
      quotes: [].concat(...slices.map(s => s.quotes.map(q => ({
        K: q.K, T: s.T, sigma: q.sig, bsIv: q.iv, isCall: q.isCall, outlier: !!q.outlier, exp: s.exp,
      })))),
      slices: slices.map(s => ({
        exp: s.exp, T: s.T, days: Math.round(s.T * 365), F: s.F, r: s.r, n: s.quotes.length,
        nFit: s.nFit, rmse: s.rmse, atm: s.atm, svi: s.svi,
      })),
      arbitrage: {
        before, after, repairedCells: repaired, totalCells: rows.length * kGrid.length,
        sviMinDensity: model === 'bs' ? minG : null, minCalendarGap: minCalGap,
      },
      stats: Object.assign(stats, {
        slices: slices.length, rate1y: rateFn(1),
        rateSource: rates && rates.points && rates.points.length ? `U.S. Treasury curve, ${rates.asOf || 'latest'}` : 'default 4.3% (Treasury curve not loaded)',
      }),
      simulated: !!chain.simulated,
      notes,
      ms: Date.now() - t0,
    };
    progress('Done', 1);
    return result;
  }

  const VolEngine = {
    cnd, black, blackVega, bsImpliedVol, mertonPrice, hestonPrice, hestonSlice, modelImpliedVol,
    brent, nelderMead, sviW, sviG, fitSviSlice, calibrate, convexMinorant,
    parseCboe, parseNyTime, expiryUtc, nyToUtc, makeRateFn, buildSurface, MODELS, DEFAULTS,
  };

  // Web Worker interface
  if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined' && typeof importScripts === 'function') {
    self.onmessage = e => {
      const { id, chain, rates, options } = e.data || {};
      try {
        const res = buildSurface(chain, rates, Object.assign({}, options, {
          onProgress: (stage, pct) => self.postMessage({ id, type: 'progress', stage, pct }),
        }));
        self.postMessage({ id, type: 'result', result: res });
      } catch (err) {
        self.postMessage({ id, type: 'error', message: String(err && err.message || err) });
      }
    };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = VolEngine;
  root.VolEngine = VolEngine;
})(typeof self !== 'undefined' ? self : this);
