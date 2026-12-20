import 'dotenv/config';
import express from 'express';

const app = express();
const shop = process.env.SHOPIFY_SHOP;
const clientId = process.env.SHOPIFY_CLIENT_ID;
const clientSecret = process.env.SHOPIFY_CLIENT_SECRET;

let token;
let tokenExpiresAt = 0;

async function ensureAccessToken() {
  if (token && Date.now() < tokenExpiresAt) return;

  const response = await fetch(
    `https://${shop}/admin/oauth/access_token`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret
      })
    }
  );

  const data = await response.json();

  if (!response.ok || !data.access_token) {
    throw new Error(
      `Token-Anforderung fehlgeschlagen (HTTP ${response.status})`
    );
  }

  token = data.access_token;
  tokenExpiresAt =
    Date.now() + Math.max(0, Number(data.expires_in || 86400) - 300) * 1000;
}
const apiVersion = process.env.SHOPIFY_API_VERSION || '2026-10';
const intervalMinutes = Math.max(5, Number(process.env.POLL_INTERVAL_MINUTES || 15));

if (!shop || !clientId || !clientSecret) {
  console.error(
    'Missing SHOPIFY_SHOP, SHOPIFY_CLIENT_ID or SHOPIFY_CLIENT_SECRET.'
  );
  process.exit(1);
}

const endpoint = `https://${shop}/admin/api/${apiVersion}/graphql.json`;

async function graphql(query, variables = {}) {
    await ensureAccessToken();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': token
    },
    body: JSON.stringify({ query, variables })
  });

  const payload = await response.json();
  if (!response.ok || payload.errors?.length) {
    throw new Error(JSON.stringify(payload.errors || payload));
  }
  return payload.data;
}

async function refreshEstimate() {
  // Shopify's own Analytics metric, not a locally approximated median.
  const analytics = await graphql(`
    query FulfillmentMedian {
      shopifyqlQuery(query: "FROM fulfillments SHOW median_hours_order_to_fulfillment SINCE -29d UNTIL today") {
        parseErrors
        tableData { columns { name dataType } rows }
      }
      shop {
        id
        ianaTimezone
      }
    }
  `);

  const result = analytics.shopifyqlQuery;
  if (result.parseErrors?.length) {
    throw new Error(`ShopifyQL parse errors: ${result.parseErrors.join('; ')}`);
  }

  const raw = result.tableData?.rows?.[0]?.median_hours_order_to_fulfillment;
  if (raw === undefined || raw === null || raw === '') {
    console.warn('No fulfillment median returned; keeping the existing metafield.');
    return { updated: false, reason: 'no_data' };
  }

  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours < 0) {
    throw new Error(`Unexpected median value: ${raw}`);
  }

  const now = new Date().toISOString();
  const mutation = await graphql(`
    mutation UpdateFulfillmentEstimate($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields { namespace key value type }
        userErrors { field message code }
      }
    }
  `, {
    metafields: [
      {
        ownerId: analytics.shop.id,
        namespace: 'custom',
        key: 'fulfillment_median_hours',
        type: 'number_decimal',
        value: String(hours)
      },
      {
        ownerId: analytics.shop.id,
        namespace: 'custom',
        key: 'fulfillment_updated_at',
        type: 'date_time',
        value: now
      }
    ]
  });

  const outcome = mutation.metafieldsSet;
  if (outcome.userErrors?.length) {
    throw new Error(JSON.stringify(outcome.userErrors));
  }

  console.log(JSON.stringify({
    updatedAt: now,
    medianHours: hours,
    timezone: analytics.shop.ianaTimezone
  }));

  return { updated: true, medianHours: hours, updatedAt: now };
}

let lastRun = { status: 'not_run' };

async function runSafely() {
  try {
    lastRun = { status: 'ok', ...(await refreshEstimate()) };
  } catch (error) {
    lastRun = { status: 'error', message: error.message, at: new Date().toISOString() };
    console.error(error);
  }
}

app.get('/health', (_req, res) => res.json({
  ok: true,
  installed: Boolean(shop && token),
  lastRun
}));

if (process.argv.includes('--once')) {
  runSafely().then(() => {
    process.exit(lastRun.status === 'ok' ? 0 : 1);
  });
} else {
  app.listen(Number(process.env.PORT || 3000), () => {
    console.log(`Fulfillment estimator listening on port ${process.env.PORT || 3000}`);
    runSafely();
    setInterval(runSafely, intervalMinutes * 60 * 1000);
  });
}
