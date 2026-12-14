# Options Pricing Volatility Tool v. 68

An interactive 3D implied-volatility surface for the Magnificent Seven stocks:
**AAPL, MSFT, GOOGL, AMZN, NVDA, META and TSLA**. Pick a ticker and a pricing model
(**Black-Scholes**, **Merton jump diffusion** or **Heston**) and the site:

1. pulls the full option chain (bid/ask for every strike and expiry) from Cboe's free delayed quotes,
2. filters it to liquid, out-of-the-money options and derives each expiry's forward from put-call parity,
3. backs out σ for every quote with the chosen model (Newton-Raphson / Brent root-finding),
4. fits an SVI smile to each expiry (robust fit, bad prints removed),
5. interpolates total variance w = σ²T across expiries along constant forward moneyness,
6. enforces no-arbitrage (butterfly and calendar). This is penalised during the fit, then verified
   model-free on call prices and repaired if needed.

The result is drawn as a rotatable, zoomable 3D surface on a black background. Axes are strike ($),
time to expiration (years) and implied volatility σ, and colours run blue → red as σ rises.

**Running cost: $0.** It's a static site. The maths runs in the visitor's browser (a Web Worker),
data comes from free public sources, and hosting is free on GitHub Pages.

---

## Put it online (about 5 minutes, all free)

You need a free GitHub account. Everything else is already set up.

1. **Create the repository.** Sign in at <https://github.com>, click **+ → New repository**, name it
   e.g. `options-pricing-volatility-tool`, keep it **Public**, then click **Create repository**.
2. **Upload the files.** On the new repo page, click **“uploading an existing file”**. Unzip the download,
   open the folder, select **everything inside it** and drag it onto the page, then click **Commit changes**.
   - On a Mac, press **⌘ Cmd + Shift + .** in Finder first so the hidden **`.github`** folder is visible
     and gets selected too.
   - Check that the repo now shows `.github`, `scripts`, `site`, `tests` and `README.md`.
     If `.github` is missing, use **Add file → Create new file**, type `.github/workflows/deploy.yml` as the
     name, paste in that file's contents, and commit.
3. **Turn on Pages.** Go to **Settings → Pages**. Under *Build and deployment → Source*, choose **GitHub Actions**.
4. **Deploy.** Open the **Actions** tab, then **Build and deploy → Run workflow**. It takes 1–2 minutes.
   A red ❌ on the very first run, triggered by your upload before Pages was on, is expected and harmless.
5. Your site is live at **`https://YOUR-USERNAME.github.io/options-pricing-volatility-tool/`**.

From then on the workflow refreshes the data every 30 minutes during U.S. market hours and redeploys
automatically. Scheduled runs on public repos are free.

**Shorter URL:** name the repository `YOUR-USERNAME.github.io` and the site lives at
`https://YOUR-USERNAME.github.io/`. **Custom domain:** optional and about $10/yr from any registrar.
Add it under Settings → Pages.

**Showing up in search:** the page has a distinctive title, description, structured data, `robots.txt`
and a `sitemap.xml`, which the workflow generates. Google usually indexes a new site within days to weeks.
To speed that up, add the site in [Google Search Console](https://search.google.com/search-console)
and submit `sitemap.xml`.

---

## Where the data comes from

| What | Source | How |
|---|---|---|
| Option chains (bid, ask, volume, OI) | Cboe delayed quotes JSON (`cdn-api.cboe.com/api/global/delayed_quotes/options/<TICKER>.json`), ~15 min delayed | The browser tries Cboe directly first. Every 30 min the GitHub Action also saves a snapshot to `data/<TICKER>.json`, which the site uses if the direct request is blocked. If Cboe is down, the Action falls back to Yahoo Finance via `yfinance`. |
| Risk-free rates | U.S. Treasury daily par yield curve (CSV) | Fetched by the Action into `data/rates.json`, converted to continuous rates and interpolated by maturity. Falls back to a flat 4.3% if unavailable. |
| Dividends / borrow | Implied from the market | Each expiry's forward F = K + (C − P)/D from put-call parity on the most at-the-money strikes. |

Cboe's delayed quotes are published for informational use. Review Cboe's terms before any
commercial use. Equity options are American-style. Fitting only out-of-the-money quotes keeps the
early-exercise premium small, but it is not removed.

## What σ means under each model

* **Black-Scholes:** the classic implied volatility.
* **Merton jump diffusion:** jump intensity λ, mean log-jump μJ and jump volatility δJ are first calibrated to
  the whole chain (vega-weighted). σ is then the diffusion volatility that reproduces each quote with those
  jumps. Skew explained by jumps drops out.
* **Heston:** κ, ξ, ρ (and v₀, θ) are calibrated to the whole chain. σ is then the variance level
  (v₀ = θ = σ²) that reproduces each quote with those dynamics. Heston prices use the Lewis (2001) Fourier
  integral with the “little trap” characteristic function and adaptive Gauss-Legendre quadrature.

Calibrated parameters and the calibration error are shown under the chart.

## Project layout

```
site/                 the website (what GitHub Pages serves)
  index.html          page + styles
  app.js              UI: ticker search box, model dropdown, Plotly 3D surface, summaries
  engine.js           the volatility engine (steps 1-5), runs as a Web Worker
  config.js           data-source order
  sample.js           simulated chains, used only by tests / offline preview
  vendor/             Plotly 2.35.2 (self-hosted; CDN fallback)
scripts/fetch_data.py data fetcher run by the GitHub Action (standard library; yfinance optional)
.github/workflows/deploy.yml   scheduled build + deploy to GitHub Pages
tests/                Node tests for the pricers and pipeline
```

## Tests

```
node tests/test_pricers.js      # normal CDF, Black/Merton/Heston pricing, IV round-trips, dates, parser
node tests/test_pipeline.js AAPL,TSLA bs,merton,heston
node tests/test_accuracy.js     # end-to-end error vs. the true surface behind simulated quotes
```

On simulated chains (Heston-generated, with bid/ask noise and bad prints) the Black-Scholes surface
matches the true implied-volatility surface to a median of about 0.03 vol points inside ±2 standard deviations.

## Tuning

Filters and grid sizes are in `DEFAULTS` at the bottom of `site/engine.js`: minimum days to expiry (7),
maximum relative spread (50%), minimum mid ($0.05), quotes per expiry (6) and grid resolution.
The default risk-free fallback is `DEFAULT_RATE`.

*Educational tool, not investment advice.*
