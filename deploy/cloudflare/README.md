# Cloudflare Workers + D1 Relay Deployment

Zero-maintenance serverless deployment for the **cork** Mobile PWA and Snapshot/Operations sync relay on Cloudflare's free tier.

## Prerequisites

- A Cloudflare account and [`wrangler`](https://developers.cloudflare.com/workers/wrangler/) (`npm install -g wrangler`)
- Node.js >= 18

## Setup Steps

1. Build the Mobile PWA assets from the repository root:

   ```bash
   npm install
   npm run build
   node deploy/cloudflare/prepare.mjs
   ```

2. Create a D1 database and copy its `database_id` into `deploy/cloudflare/wrangler.toml`:

   ```bash
   cd deploy/cloudflare
   wrangler d1 create cork-relay
   ```

3. Apply the database schema:

   ```bash
   wrangler d1 execute cork-relay --remote --file=schema.sql
   ```

4. Set your Bearer API secret (generate any strong random string):

   ```bash
   wrangler secret put CORK_SYNC_TOKEN
   ```

5. Deploy the Worker:

   ```bash
   wrangler deploy
   ```

6. Pair your computer and your phone:

   ```bash
   cork sync setup --url https://cork-relay.<your-subdomain>.workers.dev --token <YOUR_TOKEN>
   cork sync --all
   ```

   Open the printed `#pair=...` URL on your phone and add it to your Home Screen.
