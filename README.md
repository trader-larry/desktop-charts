# Desktop Charts

A TradingView-style charting app that runs on your own computer. Dark or light theme, timeframe bar,
up to 24 charts per window, drawing toolbar, watchlists with extended-hours change, price alerts,
saved layouts, indicator search, volume profile / TPO with POC, VAH and VAL,
and anchored VWAP. Charts are drawn with TradingView's open-source
[Lightweight Charts](https://github.com/tradingview/lightweight-charts) library (Apache 2.0).

Market data comes from tastytrade (DXLink streaming) when you add a login, or free delayed data from
Yahoo Finance without one. The app is **read-only charting**: it never touches accounts, positions or orders.

![Four 5-minute charts (SPY, QQQ, IWM, AAPL) with volume profiles, ticker watermarks, shaded extended hours and the watchlist with its Ext column (demo data)](docs/screenshot.png)

<details>
<summary>12-chart layout</summary>

![Twelve 5-minute charts in a 6 × 2 layout with the watchlist collapsed (demo data)](docs/layout-12.png)

</details>

## Download

**[Download the latest version](https://github.com/trader-larry/desktop-charts/releases/latest)**
and pick a zip under **Assets**. You don't need git or a GitHub account.

**Windows, easiest: nothing to install**
1. Download `desktop-charts-windows-vX.Y.Z.zip`. It includes Node.js, so there's nothing else to install.
2. Right-click the zip and choose **Extract All**.
3. Open the `desktop-charts` folder and double-click `start-windows.bat`.
   If Windows says "Windows protected your PC", click **More info → Run anyway** (first time only).
   `START-HERE.txt` in the folder has the same steps.

**Windows, Mac or Linux with your own Node.js** (`desktop-charts-vX.Y.Z.zip`, a much smaller download)

You need **Node.js 18 or newer** first (the LTS version from [nodejs.org](https://nodejs.org)).
That's the only thing to install; there are no npm packages.

*Windows*
1. Install Node.js from [nodejs.org](https://nodejs.org) (the LTS button) with the default options.
2. Download `desktop-charts-vX.Y.Z.zip`, right-click it and choose **Extract All**.
3. Open the `desktop-charts` folder and double-click `start-windows.bat`.
   If Windows says "Windows protected your PC", click **More info → Run anyway**.

*Mac*
1. Install Node.js from [nodejs.org](https://nodejs.org) (the LTS button) and run the installer.
2. Download `desktop-charts-vX.Y.Z.zip` and double-click it to unzip.
3. Open the `desktop-charts` folder, right-click `start-mac.command` and choose **Open**, then
   **Open** again. You only need to do this the first time; after that a double-click works.

*Linux*
1. Install Node.js 18 or newer (check with `node --version`).
2. Download and unzip `desktop-charts-vX.Y.Z.zip`.
3. In a terminal, `cd` into the `desktop-charts` folder and run `node server.js`, then open
   http://localhost:8787.

**When tastytrade (or Public.com) is down.** If your login can't reach the broker, the app falls back to
free delayed data and says so with an amber **Delayed (tastytrade down)** badge in the status bar (or **Delayed (tastytrade login rejected)** when tastytrade answers but refuses
your saved token: make a new refresh token and paste it in Settings), and the dot next to
each chart's symbol turns amber (green means real-time). It checks every minute whether the broker is back (click the badge to
check now); when it is, the app saves your layout and reloads onto real-time data by itself. If the
broker drops while you're already on real-time data, the app keeps retrying the stream (up to every 30 s).

**Data without any login.** Out of the box the app shows free delayed prices from Yahoo Finance:
futures (`/ES`, `/NQ`, `/YM`, `/RTY`, `/GC`, `/SI`, `/CL`, the micros `/MES`, `/MNQ`, `/MGC` and more, as the
continuous front month, about 10 minutes behind), stocks, ETFs, indexes and crypto. Charts and the
watchlist refresh every 15 to 20 seconds. Add a tastytrade login (below) for real-time data. Only the
symbols and timeframes you open are sent to Yahoo. Yahoo's data is unofficial and for personal use;
if it can't be reached, the app falls back to generated demo prices.

**Light or dark.** The sun / moon button at the top right switches between the dark theme and a
light theme with white charts (also in Settings → Display → Theme).

The charts open at **http://localhost:8787** in their own Chrome or Edge app window (no tabs or address bar), which remembers its size and position. If neither browser is installed, your default browser opens instead. To always use a normal tab, set `APPWINDOW=0` near the top of the start script. Leave the black server window open while you chart.

When a new version is out, the status bar at the bottom shows **Update available** with a link
to the release. The release page starts with these update steps:

1. Download the same kind of zip you started with from the **Assets** list: `desktop-charts-windows-vX.Y.Z.zip`
   (Node.js included) or `desktop-charts-vX.Y.Z.zip`.
2. Close the app if it's running (the chart window and the black server window).
3. Unzip the download. Inside is a `desktop-charts` folder.
4. Copy everything in it into your existing `desktop-charts` folder, replacing the files.
5. Start the app again.

Your `config.json` (tastytrade login) is never in the zip, so it's kept. Your layouts, watchlists,
drawings and alerts are stored in the browser, so they're kept too.

Optional: install the charts as an app (open http://localhost:8787 in a normal Chrome or Edge tab, then browser menu → Install). You get a Start-menu shortcut and dark title bars, and `start-windows.bat` then opens the installed app instead of a separate window.

The shortcut the browser makes only opens the page; it doesn't start the server, so on its own it
shows "This site can't be reached". On Windows, double-click `make-shortcut.bat` once instead. It
puts a **Charts** shortcut on your desktop (with the app's icon) that starts the server in a
minimized "Charts server" window if it isn't running, waits for it, then opens the app. Right-click
it to pin it to the taskbar or Start, and unpin the browser's own Charts shortcut. Close the
"Charts server" window to stop the server. (`open-charts.vbs` is what that shortcut runs.)

Each chart also remembers its zoom and scroll for every timeframe, so it reopens showing the same span. The fit button (Alt+R) puts a chart back to the default view.

The server only listens on your own machine (127.0.0.1), so nothing is exposed to your network.

## Connect tastytrade

tastytrade's API uses OAuth. You need a **client secret** and a **refresh token** from a personal OAuth app:

1. On tastytrade.com: My Profile → API → OAuth Applications. Create an application if you don't have one,
   tick the `read` scope, and save the **client secret**.
2. In that application choose Manage → Create Grant. Copy the **refresh token**.
3. In the chart app click the gear icon (top right), paste both, and press **Save and connect**.

The two values are written to `config.json` in this folder (you can also copy `config.example.json`
to `config.json` and fill it in by hand). The file is listed in `.gitignore`, so it stays out of git;
never commit it or paste its contents anywhere public. The browser never receives
the secret; the local server swaps it for short-lived tokens itself. The status bar at the bottom
turns green and says "Live" when data is streaming (hover it for details).

### Optional: Public.com data

If you have a Public.com account, the app can use Public's API instead (an account with no money in it
works for market data):

1. In your Public.com account settings, create an **API secret key** ([Public's quickstart](https://public.com/api/docs/quickstart) shows where).
2. In the chart app click the gear icon, paste it under **Public.com**, and press **Save and use Public.com**.

Stocks, ETFs, indexes and crypto then come from Public; charts and the watchlist refresh every 5 seconds.
Public only gives a day of 1-minute bars and a week of 5-minute to hourly bars (with the overnight
session), so intraday charts show those from Public and the days before from the free Yahoo data, which
has no overnight bars. Every intraday bar the app gets from Public is also saved in the `cache/` folder
next to the app, so for the symbols you chart, Public history (overnight included) builds up while the
app runs: 1 and 2-minute bars are kept 30 days, 5-minute bars a year, 15 and 30-minute bars 2 years, hourly
bars 5 years. Delete `cache/` to start over. Daily and weekly charts are all Public. Public has no futures, so futures symbols keep using the free delayed Yahoo data. Settings →
Data source → **Use** picks the source: *Automatic* (tastytrade if logged in, else Public.com if a key is
saved, else free delayed data), or always tastytrade, Public.com or free data. The key is stored in
`config.json` as `"public": { "secretKey": "..." }`, never reaches the browser, and is only sent to
api.public.com, which turns it into a short-lived access token. Only market data is read; the app never
places orders. Expected Move doesn't use Public yet: it uses tastytrade's IV if you are also logged in to
tastytrade, else the free volatility indexes / historical volatility. Symbol search and company names come
from Yahoo, as Public's API has no symbol search.

Symbols: stocks/ETFs as usual (`AAPL`, `SPY`), futures with a slash for the front month (`/ES`, `/NQ`,
`/CL`, `/GC`) or a specific contract (`/ESZ6`), crypto as `BTC/USD`.

## Using it

| | |
|---|---|
| Change symbol | Click the symbol at top left, or just start typing on the chart |
| Timeframes | 1m 2m 5m 15m 30m 1h D W in the top bar |
| Future dates | The time axis keeps showing dates and times to the right of the last bar when you scroll or zoom out, following the symbol's own trading hours (no nights or weekends for stocks, the overnight session for futures; holidays aren't known). Drawings and the Expected Move range placed in the future line up with those dates |
| Multi-chart layouts | Layout button (grid icon, top right): 1, 2, 3, 4, 6, 8, 12 (6 × 2) or 24 (12 × 2) charts. Each chart has its own symbol, timeframe, chart type and indicators. Click a chart to make it active (blue outline); the top bar, drawing tools and watchlist act on the active chart. Click a chart's title to change its symbol. Tab / Shift+Tab cycles charts, Alt+Enter (or the arrows icon in a chart's legend) maximizes one chart and restores the layout |
| Sync in layout | In the layout menu: Symbol, Interval, Crosshair (on by default) and Date range. Drawings stay on the chart they were drawn on; horizontal lines and rays show on every chart of that symbol. Select a drawing and use the "This chart / All charts" button to switch |
| Indicators | **Indicators** button or `/`. Star the ones you use for the Favorites list. Hover a legend row to hide, edit or remove it |
| Volume profile | *Volume Profile, Visible Range* (on by default), *Session Volume Profile*, *Fixed Range* (range tool in the left toolbar) |
| TPO | *TPO (Market Profile)*: letters per 30-minute period (blocks when zoomed out), POC, value area, initial balance |
| SPX levels | *SPX Levels (XSP)* in Indicators: type the day's posted SPX levels (call/put trigger and stop, UT1–3, DT1–3) into its settings; 0 hides a level. On an XSP chart they are divided by 10 automatically, on SPX they draw as posted (or pick XSP / SPX yourself). Lines run across today's regular session, 9:30 AM to 4:00 PM New York time, from the start (ahead of price); change the times in its settings. Use Defaults → Apply to all charts to update every chart at once |
| Expected Move | *Expected Move (options implied range)* in Indicators draws the price range the options market expects by each option expiration, as a range that widens from the current price: upper and lower bound = price ± price × implied volatility × √(days to expiration ÷ 365) × Std Dev. With a tastytrade login it uses the at-the-money implied volatility of each listed expiration (from tastytrade's market metrics; futures use their own options, or a matching ETF such as SPY for /ES when tastytrade has none). Without a login it uses Cboe volatility indexes from Yahoo (VIX1D/VIX9D/VIX/VIX3M/VIX6M/VIX1Y for /ES, SPY, SPX; VXN for /NQ and QQQ; RVX, VXD, GVZ, OVX for Russell, Dow, gold, oil), and for other symbols their 20-day historical volatility; the legend says which. Settings: Mode (*Listed expirations*, a point per expiration, or *Fixed terms* at 7, 14, 30, 60, 90, 180, 270 and 365 days), Horizon (Nearest, 1 week … 1 year, All; default 1 month), Std Dev 1/2/3 (about 68%, 95%, 99.7%), colors, fill, expiration dates, price-axis labels, and a Manual IV to type your own. The bounds stay flat to the right after the last expiration. With a tastytrade login, a stock's next earnings report is marked on the range with a dashed line and an **E** badge when it falls inside it, and the legend says when it is (before the open / after the close) and whether it is inside or after the range; expirations after earnings usually show a jump in the range because the earnings move is priced in. Turn it off with *Mark upcoming earnings*. On intraday charts pick *Nearest* or *1 week* so the range fits on screen. Not on monthly charts |
| Futures sessions | *Futures sessions (Asia, London, New York)* in Indicators shades the Asia and London sessions on intraday charts and leaves New York on the normal chart background. Defaults, New York time: Asia 6:00 PM–3:00 AM, London 3:00 AM–9:30 AM, New York 9:30 AM–4:00 PM (turn on "Show New York" to shade it too). In its settings you can change each session's times and color, turn sessions on or off, switch between full-height shading and a box around each session's high–low range, and show session names or high/low lines. Works in both the dark and light theme |
| Time range box | *Time range box (high/low of a time window)* in Indicators draws a box around each day's high–low between two New York times (default 7:00–9:30 AM) with a dotted 50% midline, like the rectangle tool's 50% line. In its settings you can change the start/end times, box and midline colors, fill strength, turn the midline off, extend the high/low/50% lines to the right after the window (until 4:00 PM by default), show the latest box's high/low/50% on the price axis, and limit how many days are shown. Intraday charts only; works in both the dark and light theme |
| Stray late prints | Settings → *Hide stray late prints* (on by default) removes late or out-of-sequence prints on intraday charts: wicks or whole candles far from where the bars around them trade (common in pre-market and after-hours data). Real moves and gaps, where the following bars keep trading, are kept. The newest few bars always keep their open and close, so a gap at the open shows right away (it is checked again once five bars follow). Untick it to see the raw data |
| Anchored VWAP | Anchor tool in the left toolbar, then click a bar. Bands and anchor time are in its settings |
| Drawing toolbar | Left side of the window. When the window is too short to show every tool, small up and down arrows appear at the ends; click them to scroll the tools |
| Drawings | Trend line, ray, arrow (line with an arrowhead at the second point), horizontal line/ray, vertical line, rectangle, circle, fib retracement, text, measure. Text: double-click it (or *Edit*) to change the text, font size and **Wrap text**, which wraps long notes onto several lines at a width you choose (Enter adds a line break, Ctrl+Enter saves); the *Wrap* button on the drawing bar turns it on or off. Click a drawing to select, drag to move, Delete to remove. Magnet snaps to OHLC |
| Drawing defaults | Double-click a drawing (or its gear button) to open its settings. **Save as default** keeps that colour, thickness, line style, price label, (rectangle) 50% line and (text) font size and wrap for every new drawing of that kind; **Reset to default** fills the saved style back in |
| Saved layouts | Layout name button at the top right: Save layout (Ctrl+S), Save as new layout, Rename, and a list of saved layouts to switch between (hover one for the delete ×). A dot after the name means unsaved changes. Layouts are stored in this browser |
| Price alerts | Right-click a chart → Add alert, press Alt+A (price at the cursor), click Add alert on a horizontal line's toolbar, or use the bell button → + Create. Conditions: crossing, crossing up, crossing down; once or every time. Alerts show as orange lines you can drag. When one fires: chime, pop-up, Windows/Mac notification and an entry in the bell's Log. Alerts are checked while the app is open |
| Extra windows | Layout button (grid icon) → Windows → + New window opens another window with its own charts, layout and choice of watchlist (pick it from the watchlist name). Watchlists, drawings, alerts and saved layouts are shared between windows. Extra windows reopen with the main window at the same size and position (allow pop-ups for localhost once). Rename or delete them from the same menu |
| Hide the watchlist | » in the watchlist header or the list button at the top right hides it to give the charts more room; the list button or the tab at the right edge brings it back. Remembered per window |
| Multiple watchlists | Click the watchlist's name: create a new list, make a copy, rename, switch between lists, or delete one (× on hover). With a tastytrade login the same menu also lists your tastytrade watchlists and tastytrade's ready-made lists (tasty IVR, tasty Earnings and so on). Picking one loads its current symbols from tastytrade and shows it read-only; use *Make a copy…* to get a version you can edit. It isn't stored in the app, and like any list only the one on screen streams quotes |
| Add symbols | + on the watchlist adds a symbol. Type several at once separated by commas or spaces (e.g. `UTG, BUI, MPLI, MPLX`) to add them all as separate rows |
| Watchlist options | ⋮ button on the watchlist: choose columns: Last, Change, Change %, Volume and Ext (pre-market / after-hours change % for stocks; hover for the price) |
| Range breakout scanner | **Scanner** in the top bar opens a panel under the charts that finds symbols whose **daily close broke out above a multi-day range**. Pick what to scan: one of your watchlists in this app, your tastytrade watchlists, tastytrade's ready-made lists (tasty IVR, tasty Earnings and so on, when tastytrade is connected), or type symbols. Press **Scan**. The range is the run of daily bars before the breakout whose closes stay inside a band no taller than *Max range height* (default 10% of the bottom), for at least *Min days in range* (default 5); a breakout is a close above the top of that band. Status: **Breakout** (the latest daily close), **Breaking out** (today's price is above the top but the day hasn't closed), **Broke out · date** (in the last 5 days and still above the top), and optionally **Near top**. *Settings* in the panel: range from closes or highs/lows, how many bars before the breakout the top must be set (skips steady grinds up), breakouts in the last N days, how far above the top the close must be, skip symbols already too far above, min price, min average volume, min relative volume on the breakout bar. Click a column to sort, click a row to open the symbol on the active chart on the daily timeframe with the range drawn as a rectangle (the scanner's last rectangle on that symbol is replaced; delete it like any drawing). **Save as watchlist** puts the results in a watchlist called *Breakouts*. **Clear** empties the results and removes every range box the scanner drew. **Auto-scan** (in the scanner's Settings, off by default): pick a list and one or more New York times (default 3:45 PM, 4:05 PM). On weekdays, while the app is open, it scans that list at those times, a time missed by up to 30 minutes is caught up, and new breakouts on the latest daily bar pop up with the alert chime and a Windows notification and go into the bell's Log (each symbol once per breakout day). The dot on the Scanner button shows auto-scan is on. With a tastytrade login the scanner uses tastytrade's own real-time daily bars (the same ones the charts use, today's bar included); otherwise free Yahoo data (or Public.com when that is your data source), up to 15 minutes delayed |
| Undo / redo | Ctrl+Z / Ctrl+Y (drawings) |
| Reset view | Alt+R or the corners icon |
| Refresh data | The circular-arrow button in the top bar reloads every chart in that window from the data source, plus the quotes. Zoom, drawings and indicators stay |
| Save image | Camera icon |
| RTH / ETH | Status bar button (stocks): regular hours only, or include extended hours . Pre-market and after-hours bars are shaded on intraday stock charts (turn off in Settings) |
| Background and padding | Settings → Display: chart background colour, and chart padding (top and bottom space in %, right space in bars). Default buttons put them back |
| Watermark / description | Settings → Display: large faint ticker with the company name below it, behind each chart (on by default) |
| Time zone | Status bar button or Settings |

Drawings, anchored VWAPs and fixed-range profiles are saved per symbol; the chart layout, each chart's
symbol, timeframe and indicators, the watchlist and settings are saved in your browser for next time.

**Buy/sell split in volume profiles is an estimate** from each bar's shape (where it closed within its range),
not true bid/ask order flow, which isn't available from candle data. The chart labels it "≈ buy/sell from bars".

## Update notice

A downloaded copy checks GitHub once every 12 hours for a newer release and, if
there is one, shows **Update available** in the status bar with a link to it. The ×
next to it hides it until the next version. The check only reads the public release
number from GitHub; nothing about you or your tastytrade login is sent. It never
downloads or installs anything by itself. Turn it off with `node server.js --no-update-check`
(or set `CHARTS_NO_UPDATE_CHECK=1`). Copies made with git clone don't check: use `git pull`.

## Files

- `server.js` — tiny local web server + tastytrade REST (OAuth token, quote token, symbol lookup) + free Yahoo Finance data + optional Public.com API (bars and quotes)
- `public/js/datafeed.js` — DXLink websocket client (candles, quotes), the free delayed feed and the demo feed
- `public/js/indicators.js` — indicator math and registry (add new ones here)
- `public/js/profile.js` — volume profile / TPO math and drawing
- `public/js/drawings.js` — drawing tools
- `public/js/scanner.js` — range breakout scanner (range detection and the panel under the charts)
- `public/vendor/lightweight-charts.mjs` — Lightweight Charts 5.2.1 (Apache 2.0, see LICENSE file next to it)

## For developers

To work on the code, clone the repository instead of downloading a release:

```
git clone https://github.com/trader-larry/desktop-charts.git
cd desktop-charts
node server.js
```

There are no npm packages to install; Lightweight Charts is bundled in `public/vendor/`.

**Cutting a release.** Push a version tag and GitHub builds the download for you:

```
git tag v1.2.0
git push origin v1.2.0
```

The [Release workflow](.github/workflows/release.yml) zips the tagged files into
`desktop-charts-v1.2.0.zip`, builds `desktop-charts-windows-v1.2.0.zip` (the same files plus the newest
Node.js LTS `node.exe`, checked against nodejs.org's checksums, and `START-HERE.txt` from `.github/windows/`),
and publishes both as a GitHub Release with
the update steps from [`.github/release-notes.md`](.github/release-notes.md) followed by
auto-generated notes, and adds a `VERSION` file that powers the update notice. Only committed files go in, so `config.json` (your tastytrade
credentials), `.env` files and logs can't leak. Repo-only files (the screenshots in `docs/`)
are left out by `export-ignore` lines in [.gitattributes](.gitattributes).

## License

The app's own code is MIT licensed (see `LICENSE`). Charts are rendered with
[TradingView Lightweight Charts™](https://www.tradingview.com/lightweight-charts/), Copyright TradingView, Inc.,
bundled unmodified under the Apache License 2.0 (see `NOTICE` and `public/vendor/LICENSE-lightweight-charts.txt`).

This project is not affiliated with TradingView or tastytrade. It is a charting tool, not financial advice.
