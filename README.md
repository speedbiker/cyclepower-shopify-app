# CYCLEPOWER-COMPONENTS – Shopify Fulfillment Estimate

This small Node.js service periodically reads Shopify's own Analytics median for
`median_hours_order_to_fulfillment` over the last 30 days and writes it to two
Shop metafields consumed by the theme.

## Important scope

This starter intentionally uses Shopify's Analytics metric rather than
recomputing a median from a paginated subset of orders. It currently publishes
the **historical median** only. It does not yet add speculative stock, weekday,
or workload adjustments. A global header cannot accurately promise the
fulfillment time of each individual product; product-specific stock checks
belong on product pages.

## Shopify app/token setup

1. Create a Shopify custom app for the store (or a Dev Dashboard app installed
   on the store).
2. Grant the minimum required Admin API scopes for the chosen app flow:
   `read_reports`, `read_orders`, and `write_metafields` as needed by the
   current Shopify API and your installation. Shopify may require app review or
   a different distribution flow depending on how the app is created.
3. Install the app and copy its Admin API access token securely. Do not put this
   token in theme Liquid, browser JavaScript, or any public repository.
4. Copy `.env.example` to `.env`, then set the shop's `*.myshopify.com` domain,
   token, API version, and polling interval.
5. Deploy the container on a persistent server/container platform. Keep the
   token in the hosting provider's secret/environment-variable store.
6. Start the service and check `/health`. Review server logs for the first
   successful update.
7. In Shopify Admin, create shop metafield definitions if desired:
   - `custom.fulfillment_median_hours` — Decimal
   - `custom.fulfillment_updated_at` — Date and time
8. Preview the theme. The theme snippet reads `custom.fulfillment_median_hours`.

## OAuth installation

Configure the Shopify app with these callback settings:

- App URL: `https://cyclepower-components.com`
- Allowed redirect URL: `https://cyclepower-components.com/auth/shopify/callback`
- OAuth scopes: `read_reports,write_metafields`

Set `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` in the deployment environment.
Start the service, then open:

`https://cyclepower-components.com/auth/shopify?shop=22dd47-4.myshopify.com`

The callback exchanges the authorization code for an Admin API access token and stores
it in the persistent `/app/.data/shopify-token.json` file. Mount persistent storage at
`/app/.data` and do not commit that file or expose it through the application.

## Operational cautions

- Validate that the API version is supported when deploying; Shopify versions
  are released on a schedule.
- Verify the app's scopes and the ShopifyQL metric access in the installed app.
- If the report has no rows, this service keeps the prior value rather than
  replacing it with zero.
- The metric is a trailing 30-day median, not a guaranteed dispatch promise.
- The frontend currently falls back to the existing announcement text when the
  metafield is empty. Once the value is populated, the theme's current pending
  edit will show the estimate instead of that announcement text.
- Add monitoring, retries, and secure secret management before relying on this
  service in production.
