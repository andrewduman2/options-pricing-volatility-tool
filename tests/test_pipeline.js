const E = require('../site/engine.js');
const S = require('../site/sample.js');
const tickers = process.argv[2] ? process.argv[2].split(',') : ['AAPL'];
const models = process.argv[3] ? process.argv[3].split(',') : ['bs', 'merton', 'heston'];
for (const t of tickers) {
  const chain = S.makeSampleChain(t);
  for (const model of models) {
    const t0 = Date.now();
    const r = E.buildSurface(chain, null, { model });
    const z = [].concat(...r.surface.sigma);
    const fin = z.filter(isFinite);
    console.log(`\n== ${t} ${model}  ${Date.now() - t0} ms  raw=${r.stats.raw} otm=${r.stats.otm} kept=${r.stats.kept} ivFail=${r.stats.ivFail} outliers=${r.stats.outliers} slices=${r.stats.slices}`);
    console.log(`   grid ${r.surface.T.length}x${r.surface.k.length}  sigma range ${Math.min(...fin).toFixed(3)}-${Math.max(...fin).toFixed(3)}  NaN=${z.length - fin.length}`);
    console.log(`   k range ${r.surface.k[0].toFixed(3)}..${r.surface.k.slice(-1)[0].toFixed(3)}  K ${r.surface.K[0][0].toFixed(1)}..${r.surface.K[0].slice(-1)[0].toFixed(1)}`);
    if (r.params) console.log('   params', JSON.stringify(Object.fromEntries(Object.entries(r.params).map(([k, v]) => [k, +v.toFixed(4)]))), 'calRMSE', r.calRmse.toFixed(4));
    console.log('   arb before', JSON.stringify(r.arbitrage.before), 'after', JSON.stringify(r.arbitrage.after), 'repaired', r.arbitrage.repairedCells, 'minG', r.arbitrage.sviMinDensity, 'minCalGap', r.arbitrage.minCalendarGap.toExponential(2));
    console.log('   slices: ' + r.slices.map(s => `${s.days}d n${s.nFit} atm${(s.atm * 100).toFixed(1)} rmse${(s.rmse * 100).toFixed(2)}`).join(' | '));
    if (r.notes.length) console.log('   notes', r.notes);
  }
}
