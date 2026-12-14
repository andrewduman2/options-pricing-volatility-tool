#!/usr/bin/env python3
"""
Fetch free market data for the Options Pricing Volatility Tool and write it into the site's data/ folder.

  * Option chains for the Magnificent Seven from Cboe's free delayed-quotes JSON
    (falls back to Yahoo Finance via `yfinance` if Cboe is unreachable)
  * The U.S. Treasury daily par yield curve (risk-free rates)
  * robots.txt + sitemap.xml so search engines can index the site

Runs on GitHub Actions every 30 minutes during market hours (see .github/workflows/deploy.yml).
Standard library only; yfinance is optional.

Usage: python scripts/fetch_data.py site/data [--previous URL] [--site-url URL]
"""
import argparse
import csv
import datetime as dt
import io
import json
import math
import os
import re
import sys
import time
import urllib.request

try:
    from zoneinfo import ZoneInfo
    NY = ZoneInfo("America/New_York")
except Exception:  # pragma: no cover
    NY = None

TICKERS = ["AAPL", "MSFT", "GOOGL", "AMZN", "NVDA", "META", "TSLA"]
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")
CBOE_HOSTS = ["https://cdn-api.cboe.com", "https://cdn.cboe.com"]
OCC = re.compile(r"^([A-Z.]+?)(\d{6})([CP])(\d{8})$")


def get(url, timeout=40):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA, "Accept": "application/json,text/csv,*/*",
        "Referer": "https://www.cboe.com/", "Origin": "https://www.cboe.com"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def num(v):
    try:
        x = float(str(v).replace(",", "")) if v is not None else 0.0
        return x if math.isfinite(x) else 0.0
    except ValueError:
        return 0.0


def now_et():
    t = dt.datetime.now(NY) if NY else dt.datetime.utcnow() - dt.timedelta(hours=5)
    return t.strftime("%Y-%m-%d %H:%M:%S")


# ------------------------------------------------------------------ option chains
def parse_cboe(j, ticker):
    d = j.get("data") or {}
    quotes = []
    for o in d.get("options", []):
        m = OCC.match(str(o.get("option", "")).replace(" ", ""))
        if not m or m.group(1) != ticker:  # skip adjusted / non-standard roots
            continue
        y = m.group(2)
        quotes.append([f"20{y[:2]}-{y[2:4]}-{y[4:6]}", m.group(3), int(m.group(4)) / 1000,
                       num(o.get("bid")), num(o.get("ask")), num(o.get("volume")),
                       num(o.get("open_interest")), num(o.get("last_trade_price"))])
    spot = num(d.get("current_price")) or num(d.get("close")) or num(d.get("prev_day_close"))
    return {"ticker": ticker, "spot": spot, "asOf": j.get("timestamp") or now_et(),
            "source": "Cboe delayed quotes (snapshot)", "quotes": quotes}


def fetch_cboe(ticker):
    last = None
    for host in CBOE_HOSTS:
        try:
            j = json.loads(get(f"{host}/api/global/delayed_quotes/options/{ticker}.json"))
            chain = parse_cboe(j, ticker)
            if len(chain["quotes"]) > 50 and chain["spot"] > 0:
                return chain
            last = RuntimeError(f"too few quotes ({len(chain['quotes'])})")
        except Exception as e:  # noqa: BLE001
            last = e
    raise RuntimeError(f"Cboe: {last}")


def fetch_yahoo(ticker):
    import yfinance as yf  # optional dependency
    tk = yf.Ticker(ticker)
    spot = float(tk.fast_info["last_price"])
    quotes = []
    for exp in tk.options:
        ch = tk.option_chain(exp)
        for df, cp in ((ch.calls, "C"), (ch.puts, "P")):
            for _, r in df.iterrows():
                quotes.append([exp, cp, float(r["strike"]), num(r.get("bid")), num(r.get("ask")),
                               num(r.get("volume")), num(r.get("openInterest")), num(r.get("lastPrice"))])
        time.sleep(0.25)
    if len(quotes) < 50:
        raise RuntimeError("Yahoo: too few quotes")
    return {"ticker": ticker, "spot": spot, "asOf": now_et(),
            "source": "Yahoo Finance option chain (snapshot)", "quotes": quotes}


def fetch_previous(base, name):
    return json.loads(get(f"{base.rstrip('/')}/{name}", timeout=20))


# ------------------------------------------------------------------ Treasury curve
def tenor_years(col):
    m = re.match(r"^\s*([\d.]+)\s*(Mo|Month|Months|Yr|Year|Years)\b", col.strip(), re.I)
    if not m:
        return None
    n = float(m.group(1))
    return n / 12 if m.group(2).lower().startswith("mo") else n


def parse_treasury_csv(text):
    rows = list(csv.DictReader(io.StringIO(text)))
    if not rows:
        return None

    def d(r):
        return dt.datetime.strptime(r["Date"].strip(), "%m/%d/%Y").date()
    rows.sort(key=d, reverse=True)
    latest = rows[0]
    pts = []
    for col, val in latest.items():
        yrs = tenor_years(col or "")
        if yrs is None or val in (None, "", "N/A"):
            continue
        y = num(val) / 100
        # bills: bond-equivalent ~ simple yield; notes/bonds: semiannual compounding -> continuous
        r = math.log(1 + y * yrs) / yrs if yrs <= 1 else 2 * math.log(1 + y / 2)
        pts.append([round(yrs, 6), round(r, 6)])
    pts.sort()
    return {"asOf": d(latest).isoformat(), "source": "U.S. Treasury daily par yield curve", "points": pts}


def fetch_treasury():
    year = dt.date.today().year
    for y in (year, year - 1):
        url = ("https://home.treasury.gov/resource-center/data-chart-center/interest-rates/"
               f"daily-treasury-rates.csv/{y}/all?type=daily_treasury_yield_curve"
               f"&field_tdr_date_value={y}&page&_format=csv")
        try:
            res = parse_treasury_csv(get(url).decode("utf-8-sig"))
            if res and len(res["points"]) >= 4:
                return res
        except Exception as e:  # noqa: BLE001
            print(f"  treasury {y}: {e}", file=sys.stderr)
    raise RuntimeError("Treasury curve unavailable")


# ------------------------------------------------------------------ main
def write_json(path, obj):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, separators=(",", ":"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("outdir")
    ap.add_argument("--previous", default="", help="URL of the currently deployed data/ folder (kept if a fetch fails)")
    ap.add_argument("--site-url", default="", help="public site URL, for sitemap.xml / robots.txt")
    a = ap.parse_args()
    os.makedirs(a.outdir, exist_ok=True)
    manifest = {"generated": now_et(), "tickers": {}}

    for t in TICKERS:
        chain, errs = None, []
        for name, fn in (("cboe", fetch_cboe), ("yahoo", fetch_yahoo)):
            try:
                chain = fn(t)
                break
            except Exception as e:  # noqa: BLE001
                errs.append(f"{name}: {e}")
        if chain is None and a.previous:
            try:
                chain = fetch_previous(a.previous, f"{t}.json")
                errs.append("kept previous snapshot")
            except Exception as e:  # noqa: BLE001
                errs.append(f"previous: {e}")
        if chain:
            write_json(os.path.join(a.outdir, f"{t}.json"), chain)
            manifest["tickers"][t] = {"asOf": chain["asOf"], "source": chain["source"], "quotes": len(chain["quotes"])}
        print(f"{t}: {'ok ' + str(len(chain['quotes'])) + ' quotes, ' + chain['source'] if chain else 'FAILED'}"
              + (f"  ({'; '.join(errs)})" if errs else ""))

    try:
        rates = fetch_treasury()
    except Exception as e:  # noqa: BLE001
        rates = None
        print(f"rates: {e}")
        if a.previous:
            try:
                rates = fetch_previous(a.previous, "rates.json")
            except Exception:  # noqa: BLE001
                pass
    if rates:
        write_json(os.path.join(a.outdir, "rates.json"), rates)
        print(f"rates: {rates['source']} {rates['asOf']} ({len(rates['points'])} tenors)")
    write_json(os.path.join(a.outdir, "manifest.json"), manifest)

    if a.site_url:
        site_root = os.path.dirname(os.path.abspath(a.outdir))
        base = a.site_url.rstrip("/") + "/"
        with open(os.path.join(site_root, "robots.txt"), "w") as f:
            f.write(f"User-agent: *\nAllow: /\nSitemap: {base}sitemap.xml\n")
        with open(os.path.join(site_root, "sitemap.xml"), "w") as f:
            f.write('<?xml version="1.0" encoding="UTF-8"?>\n'
                    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
                    f"  <url><loc>{base}</loc><lastmod>{dt.date.today().isoformat()}</lastmod>"
                    "<changefreq>hourly</changefreq></url>\n</urlset>\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
