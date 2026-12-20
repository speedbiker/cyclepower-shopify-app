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
  const nowMs = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const fulfillmentCutoff = nowMs - 30 * dayMs;

  // Small safety margin inside the default 60-day order window.
  const orderCutoff = new Date(nowMs - 59 * dayMs).toISOString();

  const durations = [];
  let cursor = null;
  let shopDetails;

  do {
    const data = await graphql(`
      query FulfillmentDurations($after: String, $filter: String!) {
        shop {
          id
          ianaTimezone
        }
        orders(
          first: 50
          after: $after
          sortKey: CREATED_AT
          query: $filter
        ) {
          edges {
            node {
              createdAt
              fulfillments(first: 250) {
                createdAt
                status
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    `, {
      after: cursor,
      filter: `created_at:>=${orderCutoff} cancelled_at:null`
    });

    if (!data?.shop || !data?.orders) {
      throw new Error('Incomplete order response; keeping existing estimate.');
    }

    shopDetails = data.shop;

    for (const { node: order } of data.orders.edges) {
      const orderedAt = Date.parse(order.createdAt);

      if (!Number.isFinite(orderedAt)) {
        throw new Error('Invalid order timestamp.');
      }

      if (!Array.isArray(order.fulfillments)) {
        throw new Error('Missing fulfillment data.');
      }

      if (order.fulfillments.length >= 250) {
        throw new Error(
          'Fulfillment limit reached; refusing an incomplete estimate.'
        );
      }

      for (const fulfillment of order.fulfillments) {
        if (fulfillment.status !== 'SUCCESS') continue;

        const fulfilledAt = Date.parse(fulfillment.createdAt);

        if (!Number.isFinite(fulfilledAt)) {
          throw new Error('Invalid fulfillment timestamp.');
        }

        if (
          fulfilledAt < fulfillmentCutoff ||
          fulfilledAt > nowMs ||
          fulfilledAt < orderedAt
        ) continue;

        durations.push((fulfilledAt - orderedAt) / 3600000);
      }
    }

    const page = data.orders.pageInfo;

    if (page.hasNextPage && !page.endCursor) {
      throw new Error('Missing pagination cursor.');
    }

    cursor = page.hasNextPage ? page.endCursor : null;
  } while (cursor);

  if (durations.length === 0) {
    console.warn('No matching fulfillments; keeping existing metafield.');
    return { updated: false, reason: 'no_data' };
  }

  durations.sort((a, b) => a - b);

  const middle = Math.floor(durations.length / 2);
  const raw = durations.length % 2
    ? durations[middle]
    : (durations[middle - 1] + durations[middle]) / 2;

  const analytics = { shop: shopDetails };

  console.log(
    `Calculated median from ${durations.length} successful fulfillments.`
  );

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
