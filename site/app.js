/* app.js: front end for the Options Pricing Volatility Tool. */
{
  const $ = s => document.querySelector(s);
  const CFG = Object.assign({
    sources: ['live', 'snapshot'],       // where option chains come from, in order of preference
    preview: false,
    plotly: ['vendor/plotly-2.35.2.min.js', 'https://cdn.plot.ly/plotly-2.35.2.min.js'],
    liveUrls: [
      t => `https://cdn-api.cboe.com/api/global/delayed_quotes/options/${t}.json`,
      t => `https://cdn.cboe.com/api/global/delayed_quotes/options/${t}.json`,
    ],
  }, window.VOL_CONFIG || {});

  const STOCKS = [
    { s: 'AAPL', n: 'Apple' }, { s: 'MSFT', n: 'Microsoft' }, { s: 'GOOGL', n: 'Alphabet (Class A)' },
    { s: 'AMZN', n: 'Amazon' }, { s: 'NVDA', n: 'Nvidia' }, { s: 'META', n: 'Meta Platforms' }, { s: 'TSLA', n: 'Tesla' },
  ];
  const MODEL_TEXT = {
    bs: ['Black-Scholes', 'σ is the classic implied volatility: the single constant volatility that makes Black-Scholes match each option\'s mid price. The smile and skew you see are what the market charges beyond Black-Scholes\' lognormal assumption.'],
    merton: ['Merton jump diffusion', 'Jump intensity and jump-size distribution are first calibrated to the whole chain. σ is then the diffusion volatility that, together with those jumps, reproduces each quote. Crash risk the jumps already explain no longer appears as skew, so the surface flattens most at short maturities.'],
    heston: ['Heston stochastic volatility', 'Mean reversion κ, vol-of-vol ξ and spot-vol correlation ρ are calibrated to the whole chain. σ is then the variance level (v₀ = θ = σ²) that, with those dynamics, reproduces each quote. Skew explained by ρ and ξ drops out, leaving a flatter surface.'],
  };
  const PARAM_LABELS = {
    sigma: ['σ (calibrated)', 'pct'], lambda: ['λ jumps / year', 'num'], muJ: ['μJ mean log-jump', 'pct'], deltaJ: ['δJ jump vol', 'pct'],
    v0: ['√v₀ spot vol', 'sqrt'], theta: ['√θ long-run vol', 'sqrt'], kappa: ['κ mean reversion', 'num'], xi: ['ξ vol of vol', 'num'], rho: ['ρ spot-vol corr.', 'num'],
  };

  const state = { ticker: null, model: null, runId: 0, chains: new Map(), results: new Map(), showQuotes: false, fullGrid: false, plotted: false, last: null };
  const fmtUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  const pct = (x, d = 1) => (x * 100).toFixed(d) + '%';

  /* ---------------- Plotly (self-hosted, CDN fallback) ---------------- */
  const loadScript = src => new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = src; s.async = true;
    s.onload = res; s.onerror = () => rej(new Error('load failed: ' + src)); document.head.appendChild(s);
  });
  const plotlyReady = (async () => {
    if (window.Plotly) return window.Plotly;
    for (const src of CFG.plotly) { try { await loadScript(src); if (window.Plotly) return window.Plotly; } catch (e) { /* next */ } }
    throw new Error('The 3D plotting library could not be loaded.');
  })();
  plotlyReady.then(drawEmptyAxes).catch(e => showError(e.message));

  /* ---------------- Ticker combobox ---------------- */
  const inp = $('#ticker'), list = $('#ticker-list');
  let active = -1, items = [];
  function openList(filter) {
    const f = (filter || '').trim().toUpperCase();
    items = STOCKS.filter(x => !f || x.s.startsWith(f) || x.n.toUpperCase().includes(f) || (f === 'APPL' && x.s === 'AAPL'));
    list.innerHTML = '';
    if (!items.length) {
      const li = document.createElement('li'); li.className = 'empty';
      li.textContent = 'Only the Magnificent Seven are available for now.'; list.appendChild(li);
    }
    items.forEach((x, i) => {
      const li = document.createElement('li');
      li.id = 'opt-' + x.s; li.setAttribute('role', 'option');
      const b = document.createElement('b'); b.textContent = x.s;
      const sp = document.createElement('span'); sp.textContent = x.n;
      li.append(b, sp);
      li.addEventListener('mousedown', e => { e.preventDefault(); choose(x.s); });
      list.appendChild(li);
    });
    active = items.length ? 0 : -1;
    paintActive();
    list.hidden = false; inp.setAttribute('aria-expanded', 'true');
  }
  function closeList() { list.hidden = true; inp.setAttribute('aria-expanded', 'false'); inp.removeAttribute('aria-activedescendant'); }
  function paintActive() {
    [...list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
    if (active >= 0 && items[active]) { inp.setAttribute('aria-activedescendant', 'opt-' + items[active].s); list.children[active].scrollIntoView({ block: 'nearest' }); }
  }
  function choose(sym) {
    const st = STOCKS.find(x => x.s === sym);
    if (!st) return;
    inp.value = st.s;
    $('#ticker-hint').textContent = st.n;
    closeList();
    if (state.ticker !== st.s) { state.ticker = st.s; maybeRun(); }
  }
  inp.addEventListener('focus', () => { inp.select(); openList(''); });
  inp.addEventListener('input', () => openList(inp.value));
  inp.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (list.hidden) openList(inp.value); else { active = Math.min(items.length - 1, active + 1); paintActive(); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); paintActive(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (items[active]) choose(items[active].s); }
    else if (e.key === 'Escape') { closeList(); inp.value = state.ticker || ''; }
  });
  inp.addEventListener('blur', () => {
    const v = inp.value.trim().toUpperCase();
    const exact = STOCKS.find(x => x.s === v || (v === 'APPL' && x.s === 'AAPL'));
    if (exact) choose(exact.s); else { inp.value = state.ticker || ''; closeList(); }
  });
  $('#ticker-open').addEventListener('click', () => { inp.focus(); });

  /* ---------------- Model dropdown ---------------- */
  $('#model').addEventListener('change', e => {
    state.model = e.target.value;
    $('#model-hint').textContent = {
      bs: 'Classic implied volatility.', merton: 'Diffusion volatility net of calibrated jumps.',
      heston: 'Variance level under calibrated stochastic volatility.',
    }[state.model] || '';
    maybeRun();
  });

  /* ---------------- Data ---------------- */
  async function fetchJson(url, ms) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms || 15000);
    try {
      const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } finally { clearTimeout(t); }
  }
  async function getChain(tk) {
    const c = state.chains.get(tk);
    if (c && Date.now() - c.at < 10 * 60e3) return c.chain;
    const errors = [];
    for (const src of CFG.sources) {
      try {
        let chain = null;
        if (src === 'sample') chain = window.VolSample.makeSampleChain(tk);
        if (src === 'live') {
          for (const u of CFG.liveUrls) {
            try {
              const j = await fetchJson(u(tk), 15000);
              const p = VolEngine.parseCboe(j, tk);
              if (p.quotes.length > 50 && p.spot > 0) { p.source = 'Cboe delayed quotes (live)'; chain = p; break; }
            } catch (e) { errors.push('live: ' + e.message); }
          }
        }
        if (src === 'snapshot') {
          const j = await fetchJson(`data/${tk}.json`, 15000);
          if (j && j.quotes && j.quotes.length > 50) chain = j;
          else errors.push('snapshot: empty');
        }
        if (chain) { state.chains.set(tk, { chain, at: Date.now() }); return chain; }
      } catch (e) { errors.push(src + ': ' + e.message); }
    }
    throw new Error(`Couldn't load option quotes for ${tk} right now (${errors.join('; ') || 'no source'}). Please try again in a few minutes.`);
  }
  let ratesP = null;
  const getRates = () => ratesP || (ratesP = (CFG.sources.includes('sample') ? Promise.resolve(null)
    : fetchJson('data/rates.json', 8000).catch(() => null)));

  /* ---------------- Engine (Web Worker, main-thread fallback) ---------------- */
  let worker = null, workerBusy = false;
  function compute(chain, rates, model, id) {
    return new Promise((resolve, reject) => {
      const onProgress = (stage, p) => { if (id === state.runId) setProgress(stage, p); };
      const mainThread = () => setTimeout(() => {
        try { resolve(VolEngine.buildSurface(chain, rates, { model, onProgress })); } catch (e) { reject(e); }
      }, 20);
      if (worker && workerBusy) { worker.terminate(); worker = null; }
      if (worker === null) { try { worker = CFG.worker === false ? false : new Worker('engine.js'); } catch (e) { worker = false; } }
      if (!worker) return mainThread();
      workerBusy = true;
      const w = worker;
      w.onmessage = e => {
        const d = e.data || {};
        if (d.id !== id) return;
        if (d.type === 'progress') return onProgress(d.stage, d.pct);
        workerBusy = false;
        if (d.type === 'result') resolve(d.result); else reject(new Error(d.message));
      };
      w.onerror = ev => { ev.preventDefault(); workerBusy = false; worker = false; mainThread(); };
      w.postMessage({ id, chain, rates, options: { model } });
    });
  }

  /* ---------------- Run ---------------- */
  function maybeRun() { if (state.ticker && state.model) run(); }
  async function run() {
    const id = ++state.runId, tk = state.ticker, model = state.model;
    hideError();
    setProgress(`Loading ${tk} option quotes`, 0.02);
    $('#empty-text').textContent = `Building the ${tk} surface…`;
    try {
      const chain = await getChain(tk);
      if (id !== state.runId) return;
      const key = `${tk}|${model}|${chain.asOf}`;
      let res = state.results.get(key);
      if (!res) {
        const rates = await getRates();
        res = await compute(chain, rates, model, id);
        state.results.set(key, res);
      }
      if (id !== state.runId) return;
      setProgress('Rendering', 0.98);
      await plotlyReady;
      render(res);
      if (res.simulated && !CFG.preview) {
        const b = $('#banner');
        b.textContent = 'Live market data could not be reached from this copy (some browsers block it when a page is opened from a file), so this surface uses simulated option quotes. Prices shown are not real.';
        b.hidden = false;
      } else if (!CFG.preview) $('#banner').hidden = true;
      setProgress(`${tk} · ${res.modelLabel}: surface ready`, 1, `${res.stats.kept} quotes · ${res.stats.slices} expirations · built in ${(res.ms / 1000).toFixed(1)} s`);
    } catch (e) {
      if (id !== state.runId) return;
      setProgress('Something went wrong.', 0);
      showError(e.message || String(e));
      $('#empty-text').textContent = 'No surface to show yet.';
    }
  }

  function setProgress(stage, p, sub) {
    $('#stage').textContent = stage;
    $('#bar').style.width = Math.round(Math.max(0, Math.min(1, p)) * 100) + '%';
    $('#stage-sub').textContent = sub || '';
  }
  function showError(m) { const e = $('#err'); e.textContent = m; e.hidden = false; }
  function hideError() { $('#err').hidden = true; }

  /* ---------------- Plot ---------------- */
  const WHITE = '#ffffff';
  const axis = (title, fmt, extra) => Object.assign({
    title: { text: title, font: { color: WHITE, size: 14 } },
    color: WHITE, tickfont: { color: WHITE, size: 11 }, tickformat: fmt,
    showline: true, linecolor: WHITE, linewidth: 2, mirror: false,
    ticks: 'outside', tickcolor: WHITE, ticklen: 6, tickwidth: 1.5,
    showgrid: true, gridcolor: 'rgba(255,255,255,0.22)', gridwidth: 1,
    zeroline: false, showbackground: false, showspikes: true, spikecolor: 'rgba(255,255,255,0.6)', spikethickness: 1,
  }, extra || {});
  const narrow = () => ($('#plot').clientWidth || window.innerWidth) < 640;
  const BASE_EYE = { x: -1.25, y: -1.85, z: 0.95 };
  const defaultEye = () => { const f = narrow() ? 2 : 1; return { x: BASE_EYE.x * f, y: BASE_EYE.y * f, z: BASE_EYE.z * f }; };
  function layout(res) {
    return {
      paper_bgcolor: '#000', plot_bgcolor: '#000',
      font: { family: '"IBM Plex Sans", system-ui, sans-serif', color: WHITE },
      margin: { l: 0, r: 0, t: 0, b: 0 },
      uirevision: 'keep-camera',
      hoverlabel: { bgcolor: '#0d1014', bordercolor: WHITE, font: { color: WHITE, size: 13 } },
      scene: {
        bgcolor: '#000',
        xaxis: axis('Strike price K ($)', '$,.0f'),
        yaxis: axis('Time to expiration T (years)', '.2f'),
        zaxis: axis('Implied volatility σ', '.0%'),
        aspectmode: 'manual', aspectratio: { x: 1.45, y: 1.25, z: 0.85 },
        camera: { eye: defaultEye(), center: { x: 0, y: 0, z: -0.1 }, up: { x: 0, y: 0, z: 1 } },
        dragmode: 'turntable',
      },
      showlegend: false,
      annotations: res ? [] : [],
    };
  }
  const plotConfig = { responsive: true, displaylogo: false, scrollZoom: true, displayModeBar: 'hover',
    modeBarButtonsToRemove: ['resetCameraLastSave3d', 'hoverClosest3d'], toImageButtonOptions: { filename: 'volatility-surface', scale: 2 } };

  function drawEmptyAxes() {
    if (state.plotted) return;
    const L = layout(null);
    L.scene.xaxis.range = [100, 400]; L.scene.yaxis.range = [0, 2]; L.scene.zaxis.range = [0, 0.8];
    Plotly.newPlot('plot', [{ type: 'scatter3d', mode: 'markers', x: [], y: [], z: [], hoverinfo: 'skip' }], L, plotConfig);
  }

  function niceStep(span, n) {
    const raw = span / n, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
    return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
  }

  function render(res) {
    state.last = res;
    const sf = res.surface, view = state.fullGrid ? sf : sf.quoted;
    const Y = sf.T.map(T => sf.k.map(() => T));
    const days = sf.days.map(d => sf.k.map(() => d));
    const allK = [].concat(...view.K), Kmin = Math.min(...allK), Kmax = Math.max(...allK);
    const Tmin = sf.T[0], Tmax = sf.T[sf.T.length - 1];
    const allZ = [].concat(...view.sigma).filter(isFinite), zMin = Math.min(...allZ), zMax = Math.max(...allZ);
    const zFmt = zMax - zMin < 0.06 ? '.1%' : '.0%';
    const surface = {
      type: 'surface', x: view.K, y: Y, z: view.sigma, customdata: days,
      colorscale: 'Jet', reversescale: false, cmin: undefined, cmax: undefined,
      showscale: true,
      colorbar: Object.assign({ title: { text: 'σ', font: { color: WHITE, size: 15 } }, tickformat: zFmt, tickfont: { color: WHITE },
        outlinecolor: 'rgba(255,255,255,0.5)', outlinewidth: 1 }, narrow()
        ? { orientation: 'h', x: 0.5, xanchor: 'center', y: 0.01, yanchor: 'bottom', len: 0.8, thickness: 10 }
        : { thickness: 14, len: 0.7, x: 0.98 }),
      contours: {
        x: { show: true, start: Kmin, end: Kmax, size: niceStep(Kmax - Kmin, 24), color: 'rgba(0,0,0,0.28)', width: 1, highlightcolor: WHITE },
        y: { show: true, start: Tmin, end: Tmax, size: niceStep(Tmax - Tmin, 24), color: 'rgba(0,0,0,0.28)', width: 1, highlightcolor: WHITE },
        z: { show: false, highlightcolor: WHITE },
      },
      lighting: { ambient: 0.78, diffuse: 0.55, specular: 0.12, roughness: 0.65, fresnel: 0.1 },
      hovertemplate: 'Strike %{x:$,.2f}<br>T %{y:.3f} yr (%{customdata} days)<br>σ %{z:.2%}<extra></extra>',
      name: 'surface',
    };
    const good = res.quotes.filter(q => !q.outlier), bad = res.quotes.filter(q => q.outlier);
    const qTrace = (qs, color, symbol, label) => ({
      type: 'scatter3d', mode: 'markers', visible: state.showQuotes,
      x: qs.map(q => q.K), y: qs.map(q => q.T), z: qs.map(q => q.sigma),
      text: qs.map(q => `${q.exp} ${q.isCall ? 'call' : 'put'}`),
      marker: { size: symbol === 'x' ? 3.5 : 2.4, color, symbol, opacity: 0.95, line: { width: 0 } },
      hovertemplate: `${label}<br>%{text}<br>Strike %{x:$,.2f} · T %{y:.3f} yr<br>σ %{z:.2%}<extra></extra>`,
    });
    const traces = [surface, qTrace(good, WHITE, 'circle', 'Market quote'), qTrace(bad, '#ff4d6d', 'x', 'Outlier (excluded)')];
    const L = layout(res);
    L.scene.xaxis.range = [Kmin, Kmax];
    L.scene.yaxis.range = [Tmax, Tmin]; // time runs toward the viewer, as in the classic surface plot
    L.scene.zaxis.tickformat = zFmt;
    const qK = res.quotes.filter(q => q.K >= Kmin && q.K <= Kmax);
    traces[1] = qTrace(qK.filter(q => !q.outlier), WHITE, 'circle', 'Market quote');
    traces[2] = qTrace(qK.filter(q => q.outlier), '#ff4d6d', 'x', 'Outlier (excluded)');
    Plotly.react('plot', traces, L, plotConfig);
    state.plotted = true;
    $('#empty').hidden = true;
    $('#tools').hidden = false;
    $('#plot').setAttribute('aria-label', `3D implied volatility surface for ${res.ticker} under ${res.modelLabel}: strike on the x axis, time to expiration on the y axis, implied volatility on the z axis.`);
    renderFacts(res);
    renderDetails(res);
  }

  /* camera controls */
  function eye() {
    const gd = $('#plot'), c = gd._fullLayout && gd._fullLayout.scene && gd._fullLayout.scene._scene && gd._fullLayout.scene._scene.getCamera
      ? gd._fullLayout.scene._scene.getCamera() : (gd.layout && gd.layout.scene && gd.layout.scene.camera);
    return (c && c.eye) || defaultEye();
  }
  const zoom = f => { const e = eye(); Plotly.relayout('plot', { 'scene.camera.eye': { x: e.x * f, y: e.y * f, z: e.z * f } }); };
  $('#zin').addEventListener('click', () => zoom(0.8));
  $('#zout').addEventListener('click', () => zoom(1.25));
  $('#reset').addEventListener('click', () => Plotly.relayout('plot', { 'scene.camera': { eye: defaultEye(), center: { x: 0, y: 0, z: -0.1 }, up: { x: 0, y: 0, z: 1 } } }));
  $('#full').addEventListener('click', e => {
    state.fullGrid = !state.fullGrid;
    e.currentTarget.setAttribute('aria-pressed', String(state.fullGrid));
    if (state.last) render(state.last);
  });
  $('#quotes').addEventListener('click', e => {
    state.showQuotes = !state.showQuotes;
    e.currentTarget.setAttribute('aria-pressed', String(state.showQuotes));
    e.currentTarget.textContent = state.showQuotes ? 'Hide market quotes' : 'Show market quotes';
    if (state.plotted) Plotly.restyle('plot', { visible: state.showQuotes }, [1, 2]);
  });

  /* ---------------- Summary + details ---------------- */
  function el(tag, text, cls) { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; }
  function fact(label, value, sub, cls) {
    const d = el('div'); d.append(el('dt', label));
    const dd = el('dd', value, cls); if (sub) dd.append(el('small', sub));
    d.append(dd); return d;
  }
  function asOfText(res) {
    const t = res.asOfUtc;
    if (!isFinite(t)) return String(res.asOf || '—');
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(t)) + ' ET';
  }
  function renderFacts(res) {
    const f = $('#facts'); f.innerHTML = '';
    const rmses = res.slices.map(s => s.rmse).sort((a, b) => a - b), medR = rmses[Math.floor(rmses.length / 2)];
    const a = res.arbitrage, clean = a.after.butterfly === 0 && a.after.calendar === 0;
    f.append(
      fact(`${res.ticker} price`, fmtUsd.format(res.spot), res.source),
      fact('Quotes as of', asOfText(res), res.simulated ? 'Simulated timestamp' : res.notes.length ? res.notes[0] : 'Cboe quotes run ~15 min delayed in market hours'),
      fact('Quotes used', `${res.stats.kept.toLocaleString()}`, `of ${res.stats.raw.toLocaleString()} listed · ${res.stats.outliers} outliers removed`),
      fact('Expirations', `${res.stats.slices}`, `${res.slices[0].days} to ${res.slices[res.slices.length - 1].days} days`),
      fact('Smile fit error', `${(medR * 100).toFixed(2)} vol pts`, 'median RMSE across expirations'),
      fact('No-arbitrage', clean ? 'Passed' : 'Residual', clean
        ? `butterfly + calendar · ${a.repairedCells} of ${a.totalCells} grid points adjusted`
        : `${a.after.butterfly} butterfly, ${a.after.calendar} calendar flags`, clean ? 'ok' : 'warn'),
      fact('Risk-free rate', pct(res.stats.rate1y, 2), `1-year, continuous · ${res.stats.rateSource}`),
    );
    $('#facts-sec').hidden = false;
  }
  function renderDetails(res) {
    const [title, text] = MODEL_TEXT[res.model];
    $('#model-title').textContent = title;
    $('#model-text').textContent = text;
    const P = $('#params'); P.innerHTML = '';
    if (res.params) {
      for (const [k, v] of Object.entries(res.params)) {
        const [lab, kind] = PARAM_LABELS[k] || [k, 'num'];
        const val = kind === 'pct' ? pct(v, 1) : kind === 'sqrt' ? pct(Math.sqrt(v), 1) : v.toFixed(3);
        const d = el('div'); d.append(el('b', val), el('span', lab)); P.append(d);
      }
      const d = el('div'); d.append(el('b', `${(res.calRmse * 100).toFixed(2)}`), el('span', 'calibration error (vol pts)')); P.append(d);
    }
    $('#notes').textContent = res.notes.join(' ');
    const tb = $('#slices'); tb.innerHTML = '';
    for (const s of res.slices) {
      const tr = el('tr');
      tr.append(el('td', s.exp), el('td', String(s.days)), el('td', fmtUsd.format(s.F)), el('td', pct(s.atm, 1)),
        el('td', String(s.nFit)), el('td', (s.rmse * 100).toFixed(2) + ' vp'));
      tb.append(tr);
    }
    $('#details-sec').hidden = false;
  }

  /* ---------------- Preview banner ---------------- */
  if (CFG.preview) {
    const b = $('#banner');
    b.textContent = 'Preview build: this copy can\'t reach market data, so it uses simulated option quotes from a Heston model, with simulated prices and spreads. The deployed site loads delayed Cboe quotes instead.';
    b.hidden = false;
    $('#src-note').textContent = 'Preview: all prices on this page are simulated. Educational tool, not investment advice.';
  }
}
