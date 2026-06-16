#!/usr/bin/env node
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const BILLING_URL = 'https://cursor.com/dashboard/billing';
const DOWNLOAD_DIR = path.resolve(process.cwd(), process.env.INVOICE_DIR || 'cursor_invoices');
const PROFILE_DIR = path.resolve(process.cwd(), '.playwright-chromium-profile');

const HEADLESS = process.argv.includes('--headless');
const REQUEST_TIMEOUT_MS = Number(process.env.TIMEOUT_MS || '45000');
const LOGIN_WAIT_TIMEOUT_MS = Number(process.env.LOGIN_WAIT_TIMEOUT_MS || '600000');

const BILLING_MONTH_SWITCH_POLL_MS = Number(process.env.MONTH_SWITCH_POLL_MS || '1000');
const BILLING_MONTH_SWITCH_MAX_WAIT_MS = Number(process.env.MONTH_SWITCH_WAIT_MS || '20000');

const API_BASE = 'https://invoicedata.stripe.com';
const MANIFEST_PATH = path.join(DOWNLOAD_DIR, '.cursor-invoice-manifest.json');

const MONTH_NAME_TO_NUM = {
  january: '01',
  february: '02',
  march: '03',
  april: '04',
  may: '05',
  june: '06',
  july: '07',
  august: '08',
  september: '09',
  october: '10',
  november: '11',
  december: '12',
};

function sanitizeFilename(name) {
  return String(name).replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_').trim();
}

function filenameFromContentDisposition(contentDisposition) {
  if (!contentDisposition) return null;

  // filename*=UTF-8''...
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(contentDisposition);
  if (utf8Match) {
    try {
      return sanitizeFilename(decodeURIComponent(utf8Match[1]));
    } catch {
      return sanitizeFilename(utf8Match[1]);
    }
  }

  // filename="..."
  const fallbackMatch = /filename="?([^"]+)"?/i.exec(contentDisposition);
  if (!fallbackMatch) return null;
  return sanitizeFilename(fallbackMatch[1]);
}

function filenameFromUrl(urlString, fallback) {
  try {
    const url = new URL(urlString);
    const base = path.basename(url.pathname) || fallback;
    return sanitizeFilename(base.endsWith('.pdf') ? base : `${base}.pdf`);
  } catch {
    return fallback;
  }
}

function parseMonthFolder(monthLabel) {
  // Example: "June 2026"
  const match =
    /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})$/i.exec(
      monthLabel.trim()
    );
  if (!match) return null;
  const monthNum = MONTH_NAME_TO_NUM[match[1].toLowerCase()];
  if (!monthNum) return null;
  return `${match[2]}-${monthNum}`;
}

function parseInvoiceLink(invoiceUrl) {
  // Expected shape on the page: https://invoice.stripe.com/i/<merchantToken>/<invoiceSecret>
  const parsed = new URL(invoiceUrl);
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 3 || parts[0] !== 'i') return null;
  const merchantToken = parts[1];
  const invoiceSecret = parts[2];
  if (!merchantToken || !invoiceSecret) return null;
  return {
    invoiceUrl,
    merchantToken,
    invoiceSecret,
    invoiceKey: `${merchantToken}/${invoiceSecret}`,
  };
}

async function withTimeout(promise, ms, label) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error(label || 'timeout')), ms);
  try {
    // The promise must accept a signal; for simple wrappers we only use this for fetch.
    return await promise(controller.signal);
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`Request failed (${res.status}) for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchBuffer(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`Request failed (${res.status}) for ${url}`);
    const buf = Buffer.from(await res.arrayBuffer());
    return { buf, headers: res.headers };
  } finally {
    clearTimeout(timeout);
  }
}

function isPdfMagic(buf) {
  return buf && buf.length >= 4 && buf.subarray(0, 4).toString('utf8') === '%PDF';
}

async function loadManifest() {
  try {
    const raw = await fs.readFile(MANIFEST_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.invoices || typeof parsed.invoices !== 'object') {
      return { version: 1, invoices: {} };
    }
    return parsed;
  } catch {
    return { version: 1, invoices: {} };
  }
}

async function saveManifest(manifest) {
  await fs.writeFile(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

// The billing page has two month pickers (On-Demand Usage + Invoices). Always
// target the one in the Invoices card, not the usage-cycle picker above it.
async function findInvoiceMonthDropdownHandle(page) {
  const handle = await page.evaluateHandle(() => {
    const re = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}$/i;
    const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
    const monthFromButton = (btn) => {
      if (re.test(norm(btn.textContent))) return norm(btn.textContent);
      for (const span of btn.querySelectorAll('span')) {
        const s = norm(span.textContent);
        if (re.test(s)) return s;
      }
      return null;
    };

    const monthButtons = () =>
      Array.from(document.querySelectorAll('button[aria-haspopup="true"]')).filter((b) => monthFromButton(b));

    // Prefer the picker inside the card that contains the invoice table/links.
    const invoiceAnchor = document.querySelector('a[href*="invoice.stripe.com/i/"]');
    if (invoiceAnchor) {
      const card =
        invoiceAnchor.closest('[class*="rounded"]') ||
        invoiceAnchor.closest('table')?.closest('[class*="rounded"]') ||
        invoiceAnchor.closest('table')?.parentElement?.parentElement?.parentElement;
      if (card) {
        const btn = Array.from(card.querySelectorAll('button[aria-haspopup="true"]')).find((b) => monthFromButton(b));
        if (btn) return btn;
      }
    }

    // Next: find a heading labelled "Invoices" and its sibling picker.
    for (const el of document.querySelectorAll('p, h2, h3, span, div')) {
      if (norm(el.textContent) !== 'Invoices') continue;
      const card =
        el.closest('[class*="rounded"]') ||
        el.closest('.flex.flex-col')?.parentElement ||
        el.parentElement?.parentElement?.parentElement;
      if (!card) continue;
      const btn = Array.from(card.querySelectorAll('button[aria-haspopup="true"]')).find((b) => monthFromButton(b));
      if (btn) return btn;
    }

    // Fallback: the invoices picker is typically the last month button on the page.
    const buttons = monthButtons();
    if (buttons.length >= 2) return buttons[buttons.length - 1];
    return buttons[0] || null;
  });
  return handle.asElement();
}

async function waitForBillingPageReady(page) {
  // Wait until either the month picker button OR an invoice link appears.
  // We deliberately avoid using the page heading as a signal because it
  // renders before the dynamic billing data has been fetched.
  await Promise.race([
    // A month picker button (e.g. "June 2026") – check both button.textContent
    // and inner spans in case the button's icon adds stray characters.
    page.waitForFunction(
      () => {
        const re = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}$/i;
        const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
        return Array.from(document.querySelectorAll('button')).some((b) => {
          if (re.test(norm(b.textContent))) return true;
          // Also check the direct text of child spans (handles icon fonts)
          return Array.from(b.querySelectorAll('span')).some((s) => re.test(norm(s.textContent)));
        });
      },
      { timeout: 30000 }
    ),
    // An invoice link directly in the DOM
    page.waitForSelector('a[href*="invoice.stripe.com/i/"]', {
      state: 'attached',
      timeout: 30000,
    }),
  ]).catch(() => {
    console.log('[WARN] waitForBillingPageReady: timed out; proceeding anyway.');
  });

  // Wait for Radix UI to finish hydrating. The billing page's dropdown buttons
  // receive a `data-state` attribute only after React/Radix has initialised on
  // the client. Without this wait, `collectMonthOptions` can race ahead while
  // the DOM is still in the server-rendered (pre-hydration) state and miss the
  // month picker button entirely.
  await page
    .waitForSelector('button[data-state][aria-haspopup="true"]', { timeout: 15000 })
    .catch(() => {});
}

async function needsLogin(page) {
  const currentUrl = (page.url() || '').toLowerCase();
  if (currentUrl.includes('/login') || currentUrl.includes('/auth')) return true;

  // Heuristic: if "Sign in" / "Continue" is visible.
  const locator = page.locator('text=/continue with google|sign in|log in/i').first();
  return locator.isVisible().catch(() => false);
}

async function waitForManualLogin(page, maxWaitMs) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!(await needsLogin(page))) return true;
    await page.waitForTimeout(1500);
  }
  return false;
}

async function getCurrentMonthLabel(page) {
  const handle = await findInvoiceMonthDropdownHandle(page);
  if (!handle) return null;
  try {
    return await handle.evaluate((btn) => {
      const re = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}$/i;
      const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
      if (re.test(norm(btn.textContent))) return norm(btn.textContent);
      for (const span of btn.querySelectorAll('span')) {
        const s = norm(span.textContent);
        if (re.test(s)) return s;
      }
      return null;
    });
  } finally {
    await handle.dispose();
  }
}

async function openInvoiceMonthDropdown(page) {
  const handle = await findInvoiceMonthDropdownHandle(page);
  if (!handle) {
    console.log('[openInvoiceMonthDropdown] Invoice month button not found.');
    return false;
  }
  try {
    await handle.scrollIntoViewIfNeeded().catch(() => {});
    await handle.click();
    await page
      .waitForFunction(
        () => {
          const openMenus = document.querySelectorAll(
            '[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-select-content]'
          );
          if (openMenus.length > 0) return true;
          return Array.from(document.querySelectorAll('button[aria-haspopup="true"][aria-expanded="true"]')).some((b) => {
            const re = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}$/i;
            const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
            if (re.test(norm(b.textContent))) return true;
            return Array.from(b.querySelectorAll('span')).some((s) => re.test(norm(s.textContent)));
          });
        },
        { timeout: 5000 }
      )
      .catch(() => {});
    return true;
  } finally {
    await handle.dispose();
  }
}

async function readOpenMonthMenuLabels(page) {
  return await page.evaluate(() => {
    const re = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}$/i;
    const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
    const labelFrom = (el) => {
      const full = norm(el.textContent);
      if (re.test(full)) return full;
      for (const span of el.querySelectorAll('span')) {
        const s = norm(span.textContent);
        if (re.test(s)) return s;
      }
      return null;
    };

    const candidates = [
      ...Array.from(document.querySelectorAll('button.dropdown-item-button')),
      ...Array.from(document.querySelectorAll('[role="menuitem"]')),
      ...Array.from(document.querySelectorAll('[role="menuitemradio"]')),
      ...Array.from(document.querySelectorAll('[role="option"]')),
      ...Array.from(document.querySelectorAll('[data-radix-collection-item]')),
    ];

    return [...new Set(candidates.map(labelFrom).filter(Boolean))];
  });
}

async function clickMonthMenuOption(page, targetMonthLabel) {
  const targetText = String(targetMonthLabel).trim();
  const handle = await page.evaluateHandle((target) => {
    const re = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}$/i;
    const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
    const labelFrom = (el) => {
      const full = norm(el.textContent);
      if (re.test(full)) return full;
      for (const span of el.querySelectorAll('span')) {
        const s = norm(span.textContent);
        if (re.test(s)) return s;
      }
      return null;
    };

    const candidates = [
      ...Array.from(document.querySelectorAll('button.dropdown-item-button')),
      ...Array.from(document.querySelectorAll('[role="menuitem"]')),
      ...Array.from(document.querySelectorAll('[role="menuitemradio"]')),
      ...Array.from(document.querySelectorAll('[role="option"]')),
      ...Array.from(document.querySelectorAll('[data-radix-collection-item]')),
    ];

    return (
      candidates.find((el) => {
        const label = labelFrom(el);
        if (label !== target) return false;
        if (el.getAttribute('aria-haspopup') === 'true') return false;
        return true;
      }) || null
    );
  }, targetText);

  const el = handle.asElement();
  if (!el) {
    await handle.dispose();
    return false;
  }
  try {
    await el.click();
    return true;
  } finally {
    await handle.dispose();
  }
}

async function collectMonthOptions(page) {
  // Ensure the Invoices month picker is rendered before we try to click it.
  const buttonFound = await page
    .waitForFunction(
      () => {
        const re = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}$/i;
        const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
        const monthFromButton = (btn) => {
          if (re.test(norm(btn.textContent))) return true;
          return Array.from(btn.querySelectorAll('span')).some((s) => re.test(norm(s.textContent)));
        };

        const invoiceAnchor = document.querySelector('a[href*="invoice.stripe.com/i/"]');
        if (invoiceAnchor) {
          const card =
            invoiceAnchor.closest('[class*="rounded"]') ||
            invoiceAnchor.closest('table')?.closest('[class*="rounded"]');
          if (card && Array.from(card.querySelectorAll('button[aria-haspopup="true"]')).some(monthFromButton)) {
            return true;
          }
        }

        for (const el of document.querySelectorAll('p, h2, h3, span, div')) {
          if (norm(el.textContent) !== 'Invoices') continue;
          const card = el.closest('[class*="rounded"]') || el.parentElement?.parentElement?.parentElement;
          if (card && Array.from(card.querySelectorAll('button[aria-haspopup="true"]')).some(monthFromButton)) {
            return true;
          }
        }

        return Array.from(document.querySelectorAll('button[aria-haspopup="true"]')).some(monthFromButton);
      },
      { timeout: 30000 }
    )
    .then(() => true)
    .catch(() => false);

  if (!buttonFound) {
    console.log('[collectMonthOptions] Invoice month button not found after 30 s; proceeding anyway.');
    const buttonTexts = await page.evaluate(() =>
      Array.from(document.querySelectorAll('button[aria-haspopup="true"]'))
        .map((b) => (b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 20)
    );
    console.log('[DEBUG] aria-haspopup button texts on page:', buttonTexts);
    return { months: [], hasDropdown: false, currentMonth: null };
  }

  const currentMonth = await getCurrentMonthLabel(page);
  console.log(`[collectMonthOptions] Current invoice month label: ${currentMonth}`);

  const opened = await openInvoiceMonthDropdown(page);
  if (!opened) {
    return { months: [], hasDropdown: false, currentMonth };
  }

  await page
    .waitForSelector('[role="option"], [role="menuitem"], [role="menuitemradio"], button.dropdown-item-button', {
      timeout: 5000,
    })
    .catch(() => {});

  const menuLabels = await readOpenMonthMenuLabels(page);
  console.log(`[collectMonthOptions] Dropdown month options: ${menuLabels.join(', ') || '(none)'}`);

  await page.keyboard.press('Escape').catch(() => {});

  const hasDropdown = menuLabels.length > 0;
  const months = hasDropdown ? menuLabels : currentMonth ? [currentMonth] : [];
  return { months, hasDropdown, currentMonth };
}

async function selectInvoiceMonth(page, targetMonthLabel) {
  const current = await getCurrentMonthLabel(page);
  if (current === targetMonthLabel) {
    return { ok: true, already: true };
  }

  await openInvoiceMonthDropdown(page);
  await page
    .waitForSelector('[role="option"], [role="menuitem"], [role="menuitemradio"], button.dropdown-item-button', {
      timeout: 5000,
    })
    .catch(() => {});

  const clicked = await clickMonthMenuOption(page, targetMonthLabel);

  if (!clicked) {
    const now = await getCurrentMonthLabel(page);
    if (now === targetMonthLabel) {
      return { ok: true, already: true };
    }
    return { ok: false, already: false };
  }

  return { ok: true, already: false };
}

async function waitForMonthToRender(page, targetMonthLabel) {
  const deadline = Date.now() + BILLING_MONTH_SWITCH_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    const current = await getCurrentMonthLabel(page);
    if (current === targetMonthLabel) return true;
    await page.waitForTimeout(BILLING_MONTH_SWITCH_POLL_MS);
  }
  throw new Error(`Timed out waiting for month switch to "${targetMonthLabel}"`);
}

async function waitForInvoiceLinksOnPage(page, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const links = await collectInvoiceLinksFromPage(page);
    if (links.length > 0) return links;
    await page.waitForTimeout(500);
  }
  return collectInvoiceLinksFromPage(page);
}

async function collectInvoiceLinksFromPage(page) {
  // Primary: query the live DOM for invoice anchor elements.
  const domLinks = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll('a[href]'));
    const urls = anchors
      .map((a) => a.getAttribute('href') || '')
      .filter((href) => href && href.includes('invoice.stripe.com/i/'));
    return [...new Set(urls)];
  });

  if (domLinks.length > 0) return domLinks;

  // Fallback: parse the raw page HTML with a regex. This is resilient against
  // React re-renders that can temporarily hide DOM nodes. The SSR HTML always
  // embeds the current month's invoice URLs so a regex over page.content()
  // will find them even when the live-DOM query above races with hydration.
  const html = await page.content();
  const matches = html.match(/https:\/\/invoice\.stripe\.com\/i\/[^"'\s>]+/g) ?? [];
  // HTML attribute values may contain &amp; in place of &
  const decoded = matches.map((u) => u.replace(/&amp;/g, '&'));
  return [...new Set(decoded)];
}

async function downloadInvoicePdf({ invoice, monthFolder, manifest }) {
  const existing = manifest.invoices[invoice.invoiceKey];
  if (existing?.relativePath) {
    const existingPath = path.join(DOWNLOAD_DIR, existing.relativePath);
    if (existsSync(existingPath)) return { action: 'skipped' };
  }

  const resolveUrl = `${API_BASE}/invoice_pdf_file_url/${invoice.merchantToken}/${invoice.invoiceSecret}`;
  const resolved = await fetchJson(resolveUrl);
  const fileUrl = resolved?.file_url || resolved?.fileUrl;
  if (!fileUrl) throw new Error(`Could not resolve PDF url for invoice ${invoice.invoiceKey}`);

  const fallbackName = `Invoice-${invoice.invoiceSecret.slice(-12)}.pdf`;
  const { buf, headers } = await fetchBuffer(fileUrl);
  if (!isPdfMagic(buf)) throw new Error(`Resolved file was not a PDF for invoice ${invoice.invoiceKey}`);

  const filename = filenameFromContentDisposition(headers.get('content-disposition')) || filenameFromUrl(fileUrl, fallbackName);
  const monthDir = path.join(DOWNLOAD_DIR, monthFolder);
  await fs.mkdir(monthDir, { recursive: true });
  const targetPath = path.join(monthDir, filename);

  if (!existsSync(targetPath)) {
    await fs.writeFile(targetPath, buf);
  }

  const relativePath = path.join(monthFolder, filename);
  manifest.invoices[invoice.invoiceKey] = {
    filename,
    monthFolder,
    relativePath,
    invoiceUrl: invoice.invoiceUrl,
    syncedAt: new Date().toISOString(),
  };
  return { action: 'downloaded' };
}

async function main() {
  await fs.mkdir(DOWNLOAD_DIR, { recursive: true });
  await fs.mkdir(PROFILE_DIR, { recursive: true });
  const manifest = await loadManifest();

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: HEADLESS,
    acceptDownloads: true,
    viewport: { width: 1440, height: 960 },
  });
  const page = context.pages()[0] || (await context.newPage());

  try {
    await page.goto(BILLING_URL, { waitUntil: 'domcontentloaded', timeout: REQUEST_TIMEOUT_MS });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

    if (await needsLogin(page)) {
      if (HEADLESS) {
        throw new Error('Login required. Re-run without --headless, complete login, then run with --headless.');
      }

      console.log(`Please complete login in the opened browser (waiting up to ${Math.round(LOGIN_WAIT_TIMEOUT_MS / 60000)} minutes)...`);
      const ok = await waitForManualLogin(page, LOGIN_WAIT_TIMEOUT_MS);
      if (!ok) throw new Error('Timed out waiting for login to complete.');
      await page.goto(BILLING_URL, { waitUntil: 'domcontentloaded', timeout: REQUEST_TIMEOUT_MS });
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      if (await needsLogin(page)) throw new Error('Still not logged in after manual login.');
      await waitForBillingPageReady(page);
    }

    await waitForBillingPageReady(page);

    const { months, hasDropdown, currentMonth } = await collectMonthOptions(page);
    const monthLabels = months.length > 0 ? months : (currentMonth ? [currentMonth] : []);

    let downloaded = 0;
    let skipped = 0;
    let failed = 0;
    // De-dupe invoice links within the current run; skip/existence is handled in downloadInvoicePdf().
    const seenInvoiceKeys = new Set();

    if (monthLabels.length === 0) {
      // Fallback: billing UI with no month dropdown (e.g. flat list of invoices).
      console.log('No invoice month dropdown detected; scanning current billing page for invoices.');
      console.log('[DEBUG] Current URL:', page.url());

      // Wait explicitly for at least one invoice link to appear, then settle.
      await page
        .waitForSelector('a[href*="invoice.stripe.com/i/"]', { state: 'attached', timeout: 30000 })
        .catch(() => console.log('[WARN] Timed out waiting for invoice links to appear.'));
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

      // Debug: log all Stripe invoice links currently in the DOM.
      const debugLinks = await page.evaluate(() =>
        Array.from(document.querySelectorAll('a[href]'))
          .map((a) => a.getAttribute('href') || '')
          .filter((h) => h.includes('invoice.stripe.com'))
      );
      console.log('[DEBUG] Stripe invoice links in DOM:', debugLinks);

      const invoiceLinks = await waitForInvoiceLinksOnPage(page);
      console.log(`Found ${invoiceLinks.length} invoice link(s) on this page.`);
      const monthFolder = 'all';

      for (const link of invoiceLinks) {
        const invoice = parseInvoiceLink(link);
        if (!invoice) continue;
        if (seenInvoiceKeys.has(invoice.invoiceKey)) continue;
        seenInvoiceKeys.add(invoice.invoiceKey);

        try {
          const res = await downloadInvoicePdf({ invoice, monthFolder, manifest });
          if (res.action === 'skipped') skipped += 1;
          if (res.action === 'downloaded') downloaded += 1;
          await saveManifest(manifest);
        } catch (err) {
          failed += 1;
          console.error(`Failed invoice ${invoice.invoiceKey}: ${err?.message || err}`);
        }
      }
    } else {
      console.log(`Found ${monthLabels.length} invoice month option(s).`);

      for (const monthLabel of monthLabels) {
        const monthFolder = parseMonthFolder(monthLabel) || monthLabel.replace(/\s+/g, '-');
        console.log(`\nMonth: ${monthLabel} -> ${monthFolder}`);

        const needsSwitch = hasDropdown && monthLabel !== currentMonth;
        if (needsSwitch) {
          const selection = await selectInvoiceMonth(page, monthLabel);
          if (!selection.ok) {
            console.log(`Could not switch to "${monthLabel}"; scanning current page instead.`);
          } else if (!selection.already) {
            await waitForMonthToRender(page, monthLabel);
          }
        } else {
          console.log('Month already selected (or no dropdown); scanning current page.');
        }

        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

        const invoiceLinks = await waitForInvoiceLinksOnPage(page);
        console.log(`Found ${invoiceLinks.length} invoice link(s) on this month.`);

        for (const link of invoiceLinks) {
          const invoice = parseInvoiceLink(link);
          if (!invoice) continue;

          if (seenInvoiceKeys.has(invoice.invoiceKey)) continue;
          seenInvoiceKeys.add(invoice.invoiceKey);

          try {
            const res = await downloadInvoicePdf({ invoice, monthFolder, manifest });
            if (res.action === 'skipped') skipped += 1;
            if (res.action === 'downloaded') downloaded += 1;
            // Persist after each invoice so a crash doesn't lose progress.
            await saveManifest(manifest);
          } catch (err) {
            failed += 1;
            console.error(`Failed invoice ${invoice.invoiceKey}: ${err?.message || err}`);
          }
        }
      }
    }

    console.log('\nDone.');
    console.log(`Downloaded: ${downloaded}, Skipped existing: ${skipped}, Failed: ${failed}`);
    console.log(`Invoice folder: ${DOWNLOAD_DIR}`);
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});

