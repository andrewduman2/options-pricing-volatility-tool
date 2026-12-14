// Site configuration. Data sources are tried in order:
//   'live'     : Cboe delayed quotes fetched directly by the visitor's browser
//   'snapshot' : data/<TICKER>.json, refreshed every 30 minutes by the GitHub Action (scripts/fetch_data.py)
window.VOL_CONFIG = {
  sources: ['live', 'snapshot'],
};
