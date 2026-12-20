import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const app = express();
const clientId = process.env.SHOPIFY_CLIENT_ID;
const clientSecret = process.env.SHOPIFY_CLIENT_SECRET;
const shopDomain = process.env.SHOPIFY_SHOP;
let token = process.env.SHOPIFY_ADMIN_TOKEN;
const apiVersion = process.env.SHOPIFY_API_VERSION || '2026-10';
const intervalMinutes = Math.max(5, Number(process.env.POLL_INTERVAL_MINUTES || 15));
const tokenFile = process.env.SHOPIFY_TOKEN_FILE || path.join(process.cwd(), '.data', 'shopify-token.json');
const oauthStates = new Map();

function loadStoredToken() {
  try {
    const stored = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
    if (stored.shop && stored.accessToken) {
      return stored;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(`Could not read stored Shopify token: ${error.message}`);
    }
  }
  return null;
}

const storedToken = loadStoredToken();
let shop = shopDomain || storedToken?.shop;
if (!token && storedToken?.accessToken) {
  token = storedToken.accessToken;
}

function saveStoredToken(nextShop, accessToken) {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenFile, JSON.stringify({ shop: nextShop, accessToken }, null, 2), { mode: 0o600 });
  fs.chmodSync(tokenFile, 0o600);
}

function isValidShop(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/.test(value);
}

function getCookie(req, name) {
  const cookie = req.headers.cookie;
  if (!cookie) return null;
  const match = cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(match.indexOf('=') + 1)) : null;
}

function verifyHmac(query) {
  if (!clientSecret) return false;
  const { hmac, signature, ...fields } = query;
  const message = Object.keys(fields)
    .filter((key) => key !== 'hmac' && key !== 'signature')
    .sort()
    .map((key) => `${key}=${Array.isArray(fields[key]) ? fields[key].join(',') : fields[key]}`)
    .join('&');
  const digest = crypto.createHmac('sha256', clientSecret).update(message).digest('hex');
  if (typeof hmac !== 'string' || hmac.length !== digest.length) return false;
  return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmac));
}

async function graphql(query, variables = {}) {
  if (!shop || !token) {
    throw new Error('Shopify is not installed. Visit /auth/shopify to start OAuth.');
  }
  const endpoint = `https://${shop}/admin/api/${apiVersion}/graphql.json`;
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

app.get('/auth/shopify', (req, res) => {
  if (!clientId || !clientSecret) {
    return res.status(500).send('Missing SHOPIFY_CLIENT_ID or SHOPIFY_CLIENT_SECRET.');
  }

  const requestedShop = req.query.shop || shop;
  if (!isValidShop(requestedShop)) {
    return res.status(400).send('Provide a valid shop parameter, for example: 22dd47-4.myshopify.com');
  }

  const state = crypto.randomBytes(32).toString('hex');
  oauthStates.set(state, { shop: requestedShop, expiresAt: Date.now() + 10 * 60 * 1000 });
  res.setHeader('Set-Cookie', `shopify_oauth_state=${encodeURIComponent(state)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`);

  const appUrl = process.env.APP_URL || 'https://cyclepower-components.com';
  const redirectUri = `${appUrl.replace(/\/$/, '')}/auth/shopify/callback`;
  const scopes = process.env.SHOPIFY_SCOPES || 'read_reports,write_metafields';
  const authorizeUrl = new URL(`https://${requestedShop}/admin/oauth/authorize`);
  authorizeUrl.search = new URLSearchParams({
    client_id: clientId,
    scope: scopes,
    redirect_uri: redirectUri,
    state
  }).toString();

  res.redirect(authorizeUrl.toString());
});

app.get('/auth/shopify/callback', async (req, res) => {
  const { shop: callbackShop, code, state } = req.query;
  const savedState = getCookie(req, 'shopify_oauth_state');

  if (!clientId || !clientSecret) {
    return res.status(500).send('Missing OAuth app credentials.');
  }
  if (!isValidShop(callbackShop) || state !== savedState) {
    return res.status(400).send('Invalid OAuth state or shop.');
  }

  const pending = oauthStates.get(state);
  oauthStates.delete(state);
  if (!pending || pending.shop !== callbackShop || pending.expiresAt < Date.now()) {
    return res.status(400).send('OAuth state expired.');
  }
  if (!code || !verifyHmac(req.query)) {
    return res.status(400).send('Invalid OAuth callback.');
  }

  try {
    const response = await fetch(`https://${callbackShop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code
      })
    });
    const payload = await response.json();
    if (!response.ok || !payload.access_token) {
      throw new Error(JSON.stringify(payload));
    }

    shop = callbackShop;
    token = payload.access_token;
    saveStoredToken(shop, token);
    res.setHeader('Set-Cookie', 'shopify_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
    res.send('Shopify OAuth installation completed successfully.');
  } catch (error) {
    console.error(error);
    res.status(500).send(`Shopify OAuth failed: ${error.message}`);
  }
});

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
