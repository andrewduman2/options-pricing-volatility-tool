// End-to-end: compare the Black-Scholes surface built from noisy simulated quotes against the TRUE
// implied-vol surface of the Heston model that generated them.
const E = require('../site/engine.js');
const S = require('../site/sample.js');
for (const t of ['AAPL', 'NVDA', 'TSLA']) {
  const chain = S.makeSampleChain(t), P = chain.trueParams;
  const r = E.buildSurface(chain, null, { model: 'bs' });
  const errsIn = [], errsAll = [];
  r.surface.T.forEach((T, i) => {
    // data-supported k-range at this T: interpolate slice ranges
    r.surface.k.forEach((k, j) => {
      const K = Math.exp(k);
      const isCall = K >= 1;
      const px = E.hestonPrice(1, K, T, 1, isCall, P);
      const iv = E.bsImpliedVol(px, 1, K, T, 1, isCall);
      if (!isFinite(iv)) return;
      const e = r.surface.sigma[i][j] - iv;
      errsAll.push(Math.abs(e));
      if (Math.abs(k) < 2 * iv * Math.sqrt(T)) errsIn.push(Math.abs(e));
    });
  });
  const q = (a, p) => a.slice().sort((x, y) => x - y)[Math.floor(p * (a.length - 1))];
  console.log(`${t}: within ±2 sd of forward: median ${(q(errsIn, .5) * 100).toFixed(2)} vp, 95% ${(q(errsIn, .95) * 100).toFixed(2)} vp, max ${(Math.max(...errsIn) * 100).toFixed(2)} vp  |  whole grid incl. extrapolated wings: median ${(q(errsAll, .5) * 100).toFixed(2)}, 95% ${(q(errsAll, .95) * 100).toFixed(2)} vp`);
}
