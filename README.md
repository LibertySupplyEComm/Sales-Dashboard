# Liberty Sales Dashboard

A dark-themed sales dashboard that pulls live data from **Zoho Books** for Liberty Industrial Supply.

* **Sales team logins (`admin`)** see the entire business and can switch to any rep's view.
* **Rep logins (e.g. Dom)** see only their own invoices, accounts, orders, and profit. This is enforced on the server, so a rep can't see other data even by editing the URL.

Every page opens on **This Month** and can be switched to Last Month, This Quarter, Last Quarter, Year to Date, Last Year, or a custom date range.

## What's on it

| Page | What it shows |
|---|---|
| **Overview** | Sales excl. tax (vs the prior period), gross profit, margin, shipping, profit after shipping, invoices, active accounts, open order backlog, and A/R. Also: a 12-month sales & GP chart, top accounts, the rep leaderboard, accounts going quiet, and the top 10 accounts |
| **Accounts** | Every account tied to the rep or company: sales, gross profit, margin, invoices, **average monthly sales (trailing 12 mo)**, last order, and open A/R. You can search, filter, and sort. Click an account to see its 12-month history and invoices |
| **Profitability** | Monthly margin trend, where each invoice's cost comes from, a per-invoice P&L listing the linked POs, and POs that aren't tied to a sales order |
| **Shipping** | Company shipping & postage total, or the rep's **shipping allocation**, plus shipping as a % of sales, shipping billed to customers, and the expense list |
| **Orders & A/R** | Open sales orders not yet invoiced, draft invoices, and overdue invoices |
| **Sales Reps** (admin only) | Side-by-side rep performance. Click a rep to see the dashboard exactly as they see it |

## How the numbers are calculated

* **Sales (excl. tax)** = invoice total − sales tax. Void invoices are never counted. Draft invoices are shown separately and aren't counted (set `INCLUDE_DRAFT_INVOICES=true` to count them).
* **Gross profit** = sales excl. tax − the **purchase orders tied to it**. A PO is tied to a sale through the SO numbers in the PO's **Reference #** (e.g. `SO-00683 / SO-00710 / SO-00711`), and invoices are tied to their sales order by Zoho.
  * A PO that covers several sales orders is split across them by SO value.
  * If a sales order is invoiced in parts, each invoice gets its proportional share of the PO cost.
  * If no PO is tied to an invoice (shipped from stock), Zoho's inventory cost for those items is used. The Profitability page shows how many invoices used each cost source, and lists POs with no SO # in the reference so they can be fixed in Zoho.
* **Shipping & postage (company)** = expenses booked to the `Shipping & postage` / `Postage` expense accounts.
* **Shipping allocation (rep)** = company shipping & postage × the rep's share of company sales for the same period. Zoho's shipping expenses are weekly lump sums that aren't tied to orders, so sales share is the fair split.
* **Average monthly sales** = the account's last 12 months of sales ÷ 12 (or ÷ the months since their first order, if they're newer than that).
* **At-risk accounts** = accounts that bought in the last 12 months but haven't ordered in 60+ days (`AT_RISK_DAYS`).

## Try it now (demo data)

```bash
npm install
npm run demo
```

Open http://localhost:3000 and sign in as **sales / demo** (whole business) or **dom / demo** (Dom's view). Demo mode uses generated sample data and separate demo logins. It never touches Zoho or your real users.

## Connect it to Zoho Books

1. Go to https://api-console.zoho.com → **Add Client** → **Self Client** → Create. Copy the **Client ID** and **Client Secret** into `.env` (copy `.env.example` to `.env` first).
2. In the Self Client, open **Generate Code**, enter this scope, and set the time to 10 minutes:
   ```
   ZohoBooks.invoices.READ,ZohoBooks.salesorders.READ,ZohoBooks.purchaseorders.READ,ZohoBooks.expenses.READ
   ```
   The dashboard only needs **read** access. It never changes anything in Zoho.
3. Exchange that code for a long-lived refresh token, then paste the printed line into `.env`:
   ```bash
   npm run zoho-token -- <the code you just generated>
   ```
4. Start it:
   ```bash
   npm start
   ```
   The first sync loads invoice details one by one (Zoho allows ~100 API calls/minute), so with a couple of years of invoices it takes several minutes. The dashboard fills in as data arrives. After that it syncs every morning at 6 AM and only reloads invoices that changed. Admins can click the sync pill (top right) to sync now.

## Create logins

```bash
# The sales team (sees everything)
npm run add-user -- --username sales --role admin --name "Sales Team"

# Dom (sees only invoices where he is the Zoho salesperson)
npm run list-salespeople          # shows the exact salesperson names from Zoho
npm run add-user -- --username dom --role rep --name "Dom Pedota" --salesperson "Dom Pedota"
```

You'll be prompted for a password (8+ characters). Run the same command again to reset a password. Users are stored in `data/users.json` with bcrypt-hashed passwords.

## Hosting it as a website (free, on Netlify)

```
GitHub Actions, every day ~6 AM ET ──► pulls Zoho Books ──► saves to Netlify Blobs (private)
                                                                    │
Dom / sales team ──► https://your-site.netlify.app ──► reads ───────┘
```

* The **website is always on** (Netlify serves it; nothing to keep awake).
* **Zoho data refreshes every morning at about 6 AM Eastern.** The top-right pill shows "Zoho data as of today 6:04 AM". To refresh any other time: GitHub → **Actions** → **Daily Zoho sync** → **Run workflow**.
* Netlify's free plan allows business use. (Vercel's free plan doesn't, which is why this uses Netlify.)
* Your Zoho keys are stored only in GitHub's encrypted secrets, and the sales data only in Netlify's private storage. **Nothing sensitive is ever committed to the repo.** Even so, making the repo **private** is recommended (Settings → General → Danger Zone → Change visibility).

### One-time setup (about 20 minutes)

**1. Zoho keys** – do steps 1–3 of *Connect it to Zoho Books* above (you need Node 22 on your computer once, for `npm run zoho-token`). Keep the Client ID, Client Secret, and refresh token handy.

**2. Create the Netlify site**
1. Sign up at https://app.netlify.com with your GitHub account (free, no credit card).
2. **Add new site → Import an existing project → GitHub →** pick `Sales-Dashboard`. Netlify reads `netlify.toml`, so leave the build settings as they are and click **Deploy**.
3. In the site's **Site configuration → Environment variables**, add the logins, then **Deploys → Trigger deploy**:

   | Key | Value |
   |---|---|
   | `DASHBOARD_USER_1` | `sales \| admin \| <a strong password> \| Sales Team` |
   | `DASHBOARD_USER_2` | `dom \| rep \| <Dom's password> \| Dom Pedota \| Dom Pedota` |

   Format: `username | role | password | Display Name | Zoho salesperson name`. The last field must match the salesperson in Zoho exactly. Add more people as `DASHBOARD_USER_3`, and so on. Changing any of these signs everyone out once.
4. Note the **Site ID** (Site configuration → General → Site details), and create a **personal access token** (User settings → Applications → Personal access tokens → New access token, no expiry).

**3. Give GitHub the keys** – in the repo: **Settings → Secrets and variables → Actions → New repository secret**, add:

| Secret | Value |
|---|---|
| `ZOHO_CLIENT_ID` | from Zoho |
| `ZOHO_CLIENT_SECRET` | from Zoho |
| `ZOHO_REFRESH_TOKEN` | from `npm run zoho-token` |
| `NETLIFY_SITE_ID` | from step 2.4 |
| `NETLIFY_AUTH_TOKEN` | from step 2.4 |

**4. First load** – **Actions → Daily Zoho sync → Run workflow**. The first run loads every invoice since Jan 1 last year, about 10–15 minutes (Zoho allows ~100 API calls a minute). Daily runs after that only fetch what changed and take a minute or two.

**5. Open your site** (`https://<name>.netlify.app`, which you can rename under Site configuration → Change site name) and send the link to Dom.

If a morning update fails, GitHub emails you, the website keeps showing the last good data, and the pill turns red with the error.

### Running it on your own machine instead

`npm start` runs everything in one process: the website on port 3000, plus the Zoho sync every day at 6 AM (`SYNC_DAILY_AT`). An admin can also click the pill to sync now. Data is kept in `data/`. Logins can come from `DASHBOARD_USER_*` or `npm run add-user`. Put it behind HTTPS and set `SECURE_COOKIES=true` if it's reachable from the internet.

## Project layout

```
server/app.js       API routes and per-user data scoping (shared)
server/index.js     Long-running server with the daily 6 AM sync
server/storage.js   Data storage: local file or Netlify Blobs
netlify/functions/  The hosted API (Netlify Function)
.github/workflows/  Daily 6 AM Zoho sync job
server/zoho.js      Zoho OAuth + throttled API client
server/sync.js      Incremental sync from Zoho into data/cache.json
server/metrics.js   Sales / profit / shipping calculations
server/auth.js      Logins, roles, signed session cookies
server/demo.js      Sample data for demo mode
public/             Dashboard UI (HTML/CSS/JS + Chart.js)
scripts/            add-user, list-salespeople, zoho-token, sync-once, build
test/               npm test
```
