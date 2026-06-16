# Cursor invoice downloader

Cursor does not expose a public “list/download invoices” API for normal customers. This script automates the billing portal with Playwright, then downloads the underlying invoice PDFs from Stripe using the invoice secrets embedded in the page.

## Prerequisites

1. Node.js 18+
2. A Cursor session you can log into (Google login / 2FA may apply)

## Setup

```bash
npm install
npx playwright install chromium
```

On Linux, Chromium usually works without extra system packages. If you prefer WebKit and see missing dependency errors, install them with:

```bash
sudo npx playwright install-deps
```

## First run (non-headless login)

This opens a browser window so you can complete login once.

```bash
npm run download
```

## Subsequent runs (headless)

```bash
npm run download:headless
```

## Output

PDFs are saved under:

`cursor_invoices/<YYYY-MM>/...`

The script maintains a manifest at `cursor_invoices/.cursor-invoice-manifest.json` to skip files already downloaded.

## Useful environment variables

- `INVOICE_DIR` (default `cursor_invoices`)
- `TIMEOUT_MS` (default `45000`)
- `LOGIN_WAIT_TIMEOUT_MS` (default `600000`)
- `MONTH_SWITCH_WAIT_MS` (default `20000`)
- `MONTH_SWITCH_POLL_MS` (default `1000`)

