# Forwarding-address email import

Forward a receipt email to `receipts+<token>@your-domain` and it lands
in Settings -> Email receipt import -> Preview queue (or auto-saves if
you enable that per address). Only mail you forward is ever read. No
Gmail OAuth, no mailbox access, no AI quota spent by the webhook
(deterministic parse only; unconfident parses wait in the queue).

## Why Cloudflare (free options checked Dec 2026)

| Option | Free inbound | Domain needed | Notes |
|---|---|---|---|
| **Cloudflare Email Routing + Worker** | Unlimited, 25 MiB/msg | Yes, domain on Cloudflare DNS | Chosen. Worker free plan CPU is tiny (10ms) but ours only signs + POSTs |
| Resend inbound | 3,000/mo, 100/day, 3 inboxes | Yes | Good fallback; webhook shape differs, relay would need adapting |
| Mailgun Routes | 100/day, 1 route | Yes | 1 route is enough with token-in-address |
| Postmark inbound | Not on Free/Basic, Pro $16.50/mo | No (hosted address) | Paid, skipped |

Every free option needs a domain you control. If you don't have one,
a cheap domain (~$10/yr at Cloudflare Registrar) is the only cost;
everything else here is $0.

## One-time setup (Jonathan)

1. **Supabase**: Dashboard -> SQL Editor -> paste schema.sql section 17
   (from `-- 17. Forwarding-address`) -> Run.
2. **Vercel env vars** (Project -> Settings -> Environment Variables):
   - `EMAIL_INBOUND_SECRET` = a long random string (e.g. `openssl rand -hex 32`)
   - `NEXT_PUBLIC_EMAIL_IMPORT_DOMAIN` = your domain, e.g. `receipts.example.com`
   Redeploy after adding.
3. **Cloudflare**: add your domain (free plan), point registrar
   nameservers at Cloudflare. Then Email -> Email Routing -> enable
   (adds MX + SPF records automatically). Use a subdomain like
   `receipts.example.com` if the root domain already receives mail
   elsewhere, so existing mail is untouched.
4. **Worker**: Workers & Pages -> Create Worker -> paste
   `workers/cloudflare-email-inbound.js` -> Deploy. Worker ->
   Settings -> Variables: `EMAIL_INBOUND_SECRET` (same value as
   Vercel, as a secret) and `APP_WEBHOOK_URL` =
   `https://receipt-tracker-alpha.vercel.app/api/email-inbound`.
5. **Routing rule**: Email Routing -> Routing rules -> Catch-all ->
   Send to Worker -> pick that Worker. (Catch-all on a dedicated
   subdomain is fine; unknown tokens are rejected by the app.)
6. **App**: Settings -> Email receipt import -> Create Personal
   address (while Personal account active), copy it, repeat for
   Business while Business account active. The full address is shown
   once; Rotate issues a new one and kills the old.
7. **Gmail auto-forward (optional)**: Gmail Settings -> Forwarding ->
   add the address, confirm via the code that arrives in the preview
   queue subject/from (or temporarily point a routing rule at your
   inbox), then Filters -> from your receipt senders -> Forward to
   that address. Manual forward works too; put your Gmail in the
   sender allowlist so only your forwards are accepted.

## Security

- Address token is 64 hex chars, stored only as SHA-256 hash.
- Webhook requires HMAC-SHA256 signature + timestamp (10 min window).
- Sender allowlist per address (matches From or forwarding headers,
  since Gmail auto-forward keeps the merchant as From).
- Caps: 30/hour and 100/day per address, 12 MB webhook, attachment
  stored only if PDF/image under ~3.5 MB, dedupe by Message-ID.
- Auto-save only for confident deterministic parses; everything else
  waits for your tap in the preview queue.
