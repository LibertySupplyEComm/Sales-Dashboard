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

* **Sales (excl. tax)** = invoice total − sales tax. Void invoices are never counted. Draft invoices are shown separately as **Held invoices** and aren't counted (set `INCLUDE_DRAFT_INVOICES=true` to count them).
* **Gross profit** = sales excl. tax − the **purchase orders tied to it**. A PO is tied to a sale through the SO numbers in the PO's **Reference #** (e.g. `SO-00683 / SO-00710 / SO-00711`), and invoices are tied to their sales order by Zoho.
  * A PO that covers several sales orders is split across them by SO value.
  * A PO with no SO # whose reference is the customer's PO # (the invoice's **Purchase Order** field) is tied to that invoice.
  * **Costed by what shipped.** Each line on a sales order's POs is matched to the same product on that order's invoices and charged at the PO price for the quantity each invoice billed, oldest invoice first. When an order is billed on several invoices, each one carries only its own items, and a PO line is used up once its quantity is invoiced, so no PO dollar lands on two invoices.
  * **Stock bought on an order** (e.g. a PO for 60 rolls, an invoice for 15): only the 15 count on that invoice. The rest is stock, costed at that PO's price when it sells later. Until the order is fully billed, PO quantity not yet invoiced simply waits.
  * Freight, fees, labor and PO lines that match nothing the order billed are spread over the order's invoices by invoiced value (the unmatched ones once the order is fully billed). Products billed on an order that none of its POs bought came from stock: they get their last paid cost.
  * Stock orders on a customer's PO: products on the PO that the order didn't invoice (Zoho inventory items, or any line on a PO marked "STOCK ORDER") go on the shelf and are costed when they sell, not charged to the order's invoices.
  * A PO whose line detail hasn't been read from Zoho yet is spread over its order's invoices by invoiced value. The first read of every PO's lines is capped at 900 Zoho calls a day (`DETAIL_CALLS_PER_DAY`), so it can take a few days to cover all history.
  * If no PO is tied to an invoice (shipped from stock, web orders), each product's **last paid cost** is used: the rate on the most recent purchase order for that item dated on or before the invoice (or the first one after, if it was sold before it was bought). Lines typed in without a Zoho item are matched to PO lines by description. Lines with no purchase found use the cost on the Zoho item. If that last purchase was a PO bought for another sales order whose whole cost was counted on that order (no line detail, or the line couldn't be matched), the line costs $0 so it isn't counted twice. Labor and services never count as leftover stock. The Profitability page shows how many invoices used each cost source, and lists POs with no SO # in the reference so they can be fixed in Zoho.
* **Open order backlog** = confirmed sales orders (not draft or pending approval) minus what's already been invoiced on them.
* **P&L** (sales login only) = a monthly profit & loss for the whole business:
  revenue (sales excl. tax) − product cost (POs / last paid, as above) − shipping & postage − **cost of labor** (`Cost of labor - COGS`, `Contract labor`) = gross profit; − operating expenses (every other Zoho expense, grouped: payroll & benefits, rent & facilities, vehicles & travel, software, office, marketing, insurance, professional services, fees, taxes & general, other) = net profit.
  Expenses booked to Zoho's *Cost of Goods Sold* accounts (purchases made outside a PO) are counted on an **Other** line. Asset purchases like equipment count on an **Equipment & assets** line: every Zoho expense is counted. Expenses split across several accounts ("Itemized") count on each account. Expenses entered as Zoho *bills* or journals aren't included (the dashboard reads the Expenses module). Click a line to see the Zoho expenses behind it. Account-to-line mapping: `server/pnl.js`.
* **Cash** (sales login only) = a cash-basis report from the bank feeds Zoho Books already pulls (checking and the business card): money in vs money out each month, grouped (customer payments, suppliers, credit card payments, payroll, taxes, rent…), net cash flow, and the checking balance at each month end (today's feed balance walked back). Every bank-feed line counts, whether it's been categorized in Zoho or not; lines typed into Zoho by hand that never matched the bank aren't counted. Card purchases aren't cash until the card is paid, so they show under **Card spending** and the card bill counts as *Credit card payments*. A side panel compares cash collected and net cash flow with the accrual P&L for the same month. Needs the `ZohoBooks.banking.READ` scope. Grouping rules: `server/cash.js`.
* **Free cash flow** (Cash page): cash from operations minus equipment. Loans, line-of-credit draws and paybacks, and owner money are financing, shown on their own line. Bank lines still uncategorized in Zoho are grouped as money in or money out from the bank's description (bill pay, shipping, payroll, cash withdrawals, taxes, utilities, insurance, loan payments).
* **P&L duplicates**: when bank or card lines are categorized in Zoho they become expenses, which can repeat costs already counted. Left out (listed under *Not counted*): card payments booked to a Cost of Goods Sold account that match a PO (same vendor, within 3% of its total, within 45 days: the PO is already product cost), hand-entered payroll within 3 days of an ADP run that came in from the bank, and the same payment entered by hand and again from the feed (same amount, within 3 days, same P&L line).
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
   ZohoBooks.invoices.READ,ZohoBooks.salesorders.READ,ZohoBooks.purchaseorders.READ,ZohoBooks.expenses.READ,ZohoBooks.creditnotes.READ,ZohoBooks.banking.READ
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
Netlify scheduled check (hourly) ──► 6 AM ET: starts the background sync ──► pulls Zoho Books
                                                                              └─► saves to Netlify Blobs (private)
Dom / sales team ──► https://your-site.netlify.app ──► reads the saved data
```

* The **website is always on** (Netlify serves it; nothing to keep awake).
* **Zoho data refreshes every morning at about 6 AM Eastern.** The top-right pill shows "Zoho data as of today 6:04 AM". Admins can click the pill to update from Zoho now; it takes a couple of minutes.
* Everything lives in Netlify: the site, the logins, the Zoho keys and the data. There are no GitHub secrets or jobs.
* Netlify's free plan allows business use. (Vercel's free plan doesn't, which is why this uses Netlify.) The free plan has 300 credits a month and each deploy costs 15, so the daily update runs in a background function and never deploys. Only pushing code changes deploys. The site is now on Netlify Pro; deploys still use credits, so batch code changes into one push.
* The Zoho keys are Netlify environment variables, and the data is in Netlify's private storage. **Nothing sensitive is ever committed to the repo.** Even so, making the repo **private** is recommended.

### Netlify settings

Site configuration → Environment variables:

| Key | Value |
|---|---|
| `DASHBOARD_USER_1` | `sales \| admin \| <a strong password> \| Sales Team` |
| `DASHBOARD_USER_2` | `dom \| rep \| <Dom's password> \| Dom Pedota \| Dom Pedota` |
| `ZOHO_CLIENT_ID` | from the Zoho API console (Self Client) |
| `ZOHO_CLIENT_SECRET` | from the Zoho API console |

Login format: `username | role | password | Display Name | Zoho salesperson name`. The last field must match the salesperson in Zoho exactly. Add more people as `DASHBOARD_USER_3`, and so on. Changing any of these signs everyone out once.

After adding these, redeploy once (Deploys → Trigger deploy) so the functions see them. Each deploy uses 15 of the free plan's 300 monthly credits, so change these sparingly.

**Connect Zoho:** sign in as an admin. The dashboard shows a **Connect Zoho Books** box. In the Zoho API console, open your Self Client → **Generate Code**, enter this scope, choose 10 minutes, and paste the code into the box:
```
ZohoBooks.invoices.READ,ZohoBooks.salesorders.READ,ZohoBooks.purchaseorders.READ,ZohoBooks.expenses.READ,ZohoBooks.creditnotes.READ,ZohoBooks.banking.READ
```
The site swaps the code for a permanent key kept in its private storage and starts loading data. If Zoho ever revokes access, the box comes back; just paste a new code. (You can also set `ZOHO_REFRESH_TOKEN` as an environment variable, from `npm run zoho-token`.)

**The first load** brings in every invoice since Jan 1 last year, newest first. Each background run loads for up to 13 minutes and then starts the next run itself, so with a lot of history it fills in over about an hour. Recent months are ready first.

If a morning update fails, the website keeps showing the last good data and the pill turns red with the error. The full log is in Netlify under Logs → Functions → zoho-sync-background.

### Running it on your own machine instead

`npm start` runs everything in one process: the website on port 3000, plus the Zoho sync every day at 6 AM (`SYNC_DAILY_AT`). An admin can also click the pill to sync now. Data is kept in `data/`. Logins can come from `DASHBOARD_USER_*` or `npm run add-user`. Put it behind HTTPS and set `SECURE_COOKIES=true` if it's reachable from the internet.

## Project layout

```
server/app.js       API routes and per-user data scoping (shared)
server/index.js     Long-running server with the daily 6 AM sync
server/storage.js   Data storage: local file or Netlify Blobs
netlify/functions/  The hosted API, the hourly 6 AM check, and the background Zoho sync
server/zoho.js      Zoho OAuth + throttled API client
server/sync.js      Incremental sync from Zoho into data/cache.json
server/metrics.js   Sales / profit / shipping calculations
server/auth.js      Logins, roles, signed session cookies
server/demo.js      Sample data for demo mode
public/             Dashboard UI (HTML/CSS/JS + Chart.js)
scripts/            add-user, list-salespeople, zoho-token, sync-once, build
test/               npm test
```
