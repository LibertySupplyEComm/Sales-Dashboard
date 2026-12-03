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
   The first sync loads invoice details one by one (Zoho allows ~100 API calls/minute), so with a couple of years of invoices it takes several minutes. The dashboard fills in as data arrives. After that it re-syncs every 10 minutes and only reloads invoices that changed. Admins can click the sync pill (top right) to sync now.

## Create logins

```bash
# The sales team (sees everything)
npm run add-user -- --username sales --role admin --name "Sales Team"

# Dom (sees only invoices where he is the Zoho salesperson)
npm run list-salespeople          # shows the exact salesperson names from Zoho
npm run add-user -- --username dom --role rep --name "Dom Pedota" --salesperson "Dom Pedota"
```

You'll be prompted for a password (8+ characters). Run the same command again to reset a password. Users are stored in `data/users.json` with bcrypt-hashed passwords.

## Hosting

So Dom can reach it from anywhere, run it on any Node 18+ host with a persistent disk for the `data/` folder (a small VPS, Render, Railway, a Windows/Mac machine in the office, etc.). Put it behind HTTPS and set `SECURE_COOKIES=true`. The `data/` folder holds the Zoho cache, users, and session key. Don't commit it (it's git-ignored).

## Project layout

```
server/index.js     Express server, API routes, per-user data scoping
server/zoho.js      Zoho OAuth + throttled API client
server/sync.js      Incremental sync from Zoho into data/cache.json
server/metrics.js   Sales / profit / shipping calculations
server/auth.js      Logins, roles, signed session cookies
server/demo.js      Sample data for demo mode
public/             Dashboard UI (HTML/CSS/JS + Chart.js)
scripts/            add-user, list-salespeople, zoho-token
test/               npm test
```
