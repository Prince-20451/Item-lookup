require('dotenv').config({ path: require('path').join(__dirname, 'zoho.env') });
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const {
  CLIENT_ID,
  CLIENT_SECRET,
  ZOHO_REFRESH_TOKEN,
  ZOHO_ORG_ID,
  ZOHO_DATA_CENTER = 'zohoapis.com',
} = process.env;

const ACCOUNTS_DOMAIN = {
  'zohoapis.com': 'accounts.zoho.com',
  'zohoapis.eu': 'accounts.zoho.eu',
  'zohoapis.in': 'accounts.zoho.in',
  'zohoapis.com.au': 'accounts.zoho.com.au',
  'zohoapis.jp': 'accounts.zoho.jp',
  'zohoapis.ca': 'accounts.zohocloud.ca',
  'zohoapis.com.cn': 'accounts.zoho.com.cn',
  'zohoapis.sa': 'accounts.zoho.sa',
};

let cachedToken = null;
let cachedTokenExpiry = 0;

async function getAccessToken() {
  if (cachedToken && Date.now() < cachedTokenExpiry) {
    return cachedToken;
  }
  if (!CLIENT_ID || !CLIENT_SECRET || !ZOHO_REFRESH_TOKEN) {
    const err = new Error('Server is missing CLIENT_ID, CLIENT_SECRET, or ZOHO_REFRESH_TOKEN environment variables.');
    err.isConfigError = true;
    throw err;
  }

  const accountsDomain = ACCOUNTS_DOMAIN[ZOHO_DATA_CENTER] || 'accounts.zoho.com';
  const params = new URLSearchParams({
    refresh_token: ZOHO_REFRESH_TOKEN,
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: 'refresh_token',
  });

  const res = await fetch('https://' + accountsDomain + '/oauth/v2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  const body = await res.json().catch(() => null);

  if (!res.ok || !body || !body.access_token) {
    const msg = (body && (body.error || body.message)) || ('HTTP ' + res.status);
    throw new Error('Zoho token refresh failed: ' + msg);
  }

  cachedToken = body.access_token;
  // Refresh 2 minutes before actual expiry as a safety margin.
  cachedTokenExpiry = Date.now() + (Math.max(body.expires_in - 120, 60)) * 1000;
  return cachedToken;
}

async function zohoFetch(pathAndQuery, allowRetry = true) {
  const token = await getAccessToken();
  const res = await fetch('https://www.' + ZOHO_DATA_CENTER + pathAndQuery, {
    headers: { Authorization: 'Zoho-oauthtoken ' + token },
  });
  const body = await res.json().catch(() => null);

  // A freshly-minted token can occasionally get a spurious 401/403 if Zoho
  // hasn't fully propagated it yet. Force a new token and retry once.
  if ((res.status === 401 || res.status === 403) && allowRetry) {
    cachedToken = null;
    cachedTokenExpiry = 0;
    return zohoFetch(pathAndQuery, false);
  }

  return { ok: res.ok, status: res.status, body };
}

// Books and Inventory share the single OAuth token (scopes: ZohoBooks + ZohoInventory).
const inventoryFetch = zohoFetch;

// --- Serial number index ---
// Zoho has no "find item by serial number" endpoint - only "list serial
// numbers for a known item_id". With 2,000+ items, scanning all of them on
// every search would be far too slow, so instead we build a local
// serial-number -> item_id map in the background, and searches just look it
// up. The index is rebuilt periodically to pick up newly added serials.

let serialIndex = new Map(); // lowercase serial number -> { itemId, itemName, serialNumber }
let serialIndexBuiltAt = 0;
let serialIndexBuilding = false;

async function fetchAllBooksItems() {
  const items = [];
  let page = 1;
  for (;;) {
    const qs = 'organization_id=' + encodeURIComponent(ZOHO_ORG_ID) + '&page=' + page + '&per_page=200';
    const result = await zohoFetch('/books/v3/items?' + qs);
    if (!result.ok) throw new Error('Books items fetch failed: HTTP ' + result.status);
    const pageItems = (result.body && result.body.items) || [];
    items.push(...pageItems);
    const hasMore = result.body && result.body.page_context && result.body.page_context.has_more_page;
    if (!hasMore) break;
    page += 1;
  }
  return items;
}

async function fetchSerialNumbersForItem(itemId) {
  const serials = [];
  let page = 1;
  for (;;) {
    const qs = 'organization_id=' + encodeURIComponent(ZOHO_ORG_ID) + '&item_id=' + itemId + '&page=' + page + '&per_page=200';
    const result = await inventoryFetch('/inventory/v1/items/serialnumbers?' + qs);
    if (!result.ok) throw new Error('HTTP ' + result.status + ' ' + ((result.body && result.body.message) || ''));
    const pageSerials = (result.body && result.body.serial_numbers) || [];
    serials.push(...pageSerials);
    const hasMore = result.body && result.body.page_context && result.body.page_context.has_more_page;
    if (!hasMore) break;
    page += 1;
  }
  return serials;
}

// Zoho's item->serials endpoint only returns serials currently IN STOCK.
// Serials that have been sold (invoiced) disappear from it, but they are still
// recorded on the invoice line items. So we also index serials from invoices.
// Invoice details are cached by last_modified_time so rebuilds only re-fetch
// invoices that are new or changed.

const invoiceSerialCache = new Map(); // invoice_id -> { lm, entries: [{serial, itemId, itemName, source}] }

async function zohoFetchWithBackoff(pathAndQuery) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await zohoFetch(pathAndQuery);
    const throttled = result.status === 429 || (result.body && result.body.code === 45);
    if (!throttled) return result;
    await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
  }
  return zohoFetch(pathAndQuery);
}

async function fetchAllInvoiceSummaries() {
  const invoices = [];
  for (let page = 1; ; page++) {
    const qs = 'organization_id=' + encodeURIComponent(ZOHO_ORG_ID) + '&page=' + page + '&per_page=200';
    const result = await zohoFetchWithBackoff('/books/v3/invoices?' + qs);
    if (!result.ok) throw new Error('Invoice list fetch failed: HTTP ' + result.status);
    invoices.push(...((result.body && result.body.invoices) || []));
    if (!(result.body && result.body.page_context && result.body.page_context.has_more_page)) break;
  }
  return invoices;
}

async function indexInvoiceSerials(nextIndex) {
  const summaries = (await fetchAllInvoiceSummaries()).filter(inv => inv.status !== 'void');
  const live = new Set(summaries.map(inv => inv.invoice_id));
  for (const id of invoiceSerialCache.keys()) if (!live.has(id)) invoiceSerialCache.delete(id);

  const todo = summaries.filter(inv => {
    const c = invoiceSerialCache.get(inv.invoice_id);
    return !c || c.lm !== inv.last_modified_time;
  });

  let cursor = 0;
  async function worker() {
    while (cursor < todo.length) {
      const inv = todo[cursor++];
      try {
        const qs = 'organization_id=' + encodeURIComponent(ZOHO_ORG_ID);
        const d = await zohoFetchWithBackoff('/books/v3/invoices/' + inv.invoice_id + '?' + qs);
        if (!d.ok) throw new Error('HTTP ' + d.status);
        const entries = [];
        for (const line of (d.body.invoice.line_items || [])) {
          for (const sn of (line.serial_numbers || [])) {
            entries.push({ serial: sn, itemId: line.item_id, itemName: line.name, source: 'invoice ' + inv.invoice_number });
          }
        }
        invoiceSerialCache.set(inv.invoice_id, { lm: inv.last_modified_time, entries });
      } catch (e) {
        console.log('Invoice fetch failed for ' + inv.invoice_number + ': ' + e.message);
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);

  for (const c of invoiceSerialCache.values()) {
    for (const e of c.entries) {
      if (e.itemId) nextIndex.set(e.serial.toLowerCase(), { itemId: e.itemId, itemName: e.itemName, serialNumber: e.serial, source: e.source });
    }
  }
  return invoiceSerialCache.size;
}

async function buildSerialIndex() {
  if (serialIndexBuilding) return;
  if (!CLIENT_ID || !CLIENT_SECRET || !ZOHO_REFRESH_TOKEN || !ZOHO_ORG_ID) {
    console.log('Serial number index skipped: ZOHO_REFRESH_TOKEN not configured.');
    return;
  }

  serialIndexBuilding = true;
  const nextIndex = new Map();

  try {
    // 1) Serials recorded on invoices (covers sold items).
    let invoiceCount = 0;
    try {
      invoiceCount = await indexInvoiceSerials(nextIndex);
    } catch (e) {
      console.log('Invoice serial indexing failed: ' + e.message);
    }

    // 2) Serials currently in stock (Inventory API). Applied last so current
    //    stock data wins if a serial appears in both (e.g. sold then returned).
    const allItems = await fetchAllBooksItems();
    const trackedItems = allItems.filter(it => it.track_serial_number);

    for (const item of trackedItems) {
      try {
        const serials = await fetchSerialNumbersForItem(item.item_id);
        for (const s of serials) {
          if (!s.serialnumber) continue;
          nextIndex.set(s.serialnumber.toLowerCase(), {
            itemId: item.item_id,
            itemName: item.name,
            serialNumber: s.serialnumber,
            source: 'stock',
          });
        }
      } catch (e) {
        console.log('Serial number fetch failed for item ' + item.item_id + ': ' + e.message);
      }
    }

    serialIndex = nextIndex;
    serialIndexBuiltAt = Date.now();
    console.log('Serial number index built: ' + serialIndex.size + ' serials (' + trackedItems.length + ' tracked items, ' + invoiceCount + ' invoices).');
  } catch (e) {
    console.log('Serial number index build failed: ' + e.message);
  } finally {
    serialIndexBuilding = false;
  }
}

app.get('/api/serial-index-status', (req, res) => {
  res.json({
    size: serialIndex.size,
    builtAt: serialIndexBuiltAt ? new Date(serialIndexBuiltAt).toISOString() : null,
    building: serialIndexBuilding,
  });
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/item', async (req, res) => {
  const itemNumber = String(req.query.number || '').trim();
  if (!itemNumber) {
    return res.status(400).json({ error: 'Missing "number" query parameter.' });
  }
  if (!ZOHO_ORG_ID) {
    return res.status(500).json({ error: 'Server is missing ZOHO_ORG_ID environment variable.' });
  }

  try {
    const qs = 'organization_id=' + encodeURIComponent(ZOHO_ORG_ID);

    let result = await zohoFetch('/books/v3/items?' + qs + '&sku=' + encodeURIComponent(itemNumber));
    if (!result.ok) {
      return res.status(result.status).json({ error: (result.body && result.body.message) || 'Zoho API error' });
    }

    let items = (result.body && result.body.items) || [];

    // Fallback: exact sku filter can miss items indexed under item_name;
    // retry with a general text search and match locally.
    if (items.length === 0) {
      result = await zohoFetch('/books/v3/items?' + qs + '&search_text=' + encodeURIComponent(itemNumber));
      if (!result.ok) {
        return res.status(result.status).json({ error: (result.body && result.body.message) || 'Zoho API error' });
      }
      const candidates = (result.body && result.body.items) || [];
      items = candidates.filter(it =>
        (it.sku && it.sku.toLowerCase() === itemNumber.toLowerCase()) ||
        (it.name && it.name.toLowerCase() === itemNumber.toLowerCase())
      );
    }

    let matchedBy = 'name_or_sku';
    let matchedItemId = items[0] && items[0].item_id;

    // Fallback: no match by SKU/name - check the serial number index.
    if (items.length === 0) {
      const serialMatch = serialIndex.get(itemNumber.toLowerCase());
      if (serialMatch) {
        matchedBy = 'serial_number';
        matchedItemId = serialMatch.itemId;
      }
    }

    if (!matchedItemId) {
      return res.status(404).json({ error: 'not_found' });
    }

    const detail = await zohoFetch('/books/v3/items/' + matchedItemId + '?' + qs);
    if (!detail.ok) {
      return res.status(detail.status).json({ error: (detail.body && detail.body.message) || 'Zoho API error' });
    }

    const responseItem = (detail.body && detail.body.item) || items[0];
    res.json({ item: responseItem, matched_by: matchedBy, organization_id: ZOHO_ORG_ID });
  } catch (err) {
    res.status(err.isConfigError ? 500 : 502).json({ error: err.message });
  }
});

const SERIAL_INDEX_REBUILD_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes

app.listen(PORT, () => {
  console.log('Server running on port ' + PORT);
  buildSerialIndex();
  setInterval(buildSerialIndex, SERIAL_INDEX_REBUILD_INTERVAL_MS);
});
