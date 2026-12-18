# Telegram Mini App setup

The Worker now serves the bilingual store at `/miniapp` and exposes authenticated endpoints under `/api/miniapp/*`. D1 remains the source of truth; no second user database is introduced.

## Launching from Telegram

1. Deploy the Worker and its static assets with `npm run deploy`.
2. In the Cloudflare Worker settings, set the non-secret variable `MINI_APP_URL` to the exact HTTPS URL for the deployed Worker, ending in `/miniapp` (for example `https://<your-worker-domain>/miniapp`). The `/start` keyboard adds the Mini App launch button only when this value is configured; `/start` also installs the Mini App button beside the message composer for that user.
3. Set `BOT_USERNAME` if you want to avoid auto-detection of the bot username; otherwise the Worker uses `getMe` to build referral links.
4. Open the bot and send `/start`. The store, VPN plans, wallet, order history, referrals, support, help, and testimonials are available in the Mini App. Admins also get an in-app pending-order/top-up review queue; the rest of the existing admin management tools remain available from the bot's admin panel.

## Security and payments

- The API verifies Telegram `initData` using `BOT_TOKEN`; requests without valid, recent Telegram data are rejected. Do not add a client-side auth bypass.
- Receipt photos are uploaded to the Worker, size/type checked, then delivered to configured admin chats through the Bot API. Tracking codes can be submitted instead of a photo.
- Card-transfer orders are created only after the receipt is submitted. Wallet orders continue to use the existing immediate wallet checkout.
- The app can display a read-only demo when opened in an ordinary browser. Demo mode cannot place orders or top-ups.
- The image proxy only serves receipt images owned by the authenticated user (or accessible public testimonial images); administrators can review all receipts.

## Local preview

Run `npm run dev -- --ip 0.0.0.0`. The `/miniapp` page can be previewed in a normal browser in read-only demo mode. Authenticated purchases require opening it from Telegram after configuring an HTTPS Mini App URL.
