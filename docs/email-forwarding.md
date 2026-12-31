# Forwarding email import

Forward a receipt email and it lands in Settings -> Email receipt
import -> Preview queue (or auto-saves if you enable that per token).
Only mail you forward is ever read. The app never gets Gmail OAuth,
no AI quota is spent by the webhook (deterministic parse only;
unconfident parses wait in the queue).

Two ways to get mail into the same signed webhook
(`POST /api/email-inbound`):

- **A. Free dedicated Gmail + Apps Script (recommended, no domain).**
  Make a Gmail just for receipts, forward to it, and a small script
  inside that account polls it every 5 minutes and posts each message
  to the app.
- **B. Cloudflare Email Routing on your own domain.** Instant instead
  of 5-minute polling, but needs a domain (~$10/yr if you have none).

## Dedicated-Gmail options compared

| Option | Cost | What it exposes | Verdict |
|---|---|---|---|
| **Apps Script in the dedicated account** | Free, no domain | Script runs inside that Google account; only forwarded mail + an HMAC secret leave it. No credential stored in the app | **Chosen** |
| Gmail API OAuth on the dedicated account | Free, no domain | Still a restricted-scope OAuth client (Google verification / test-user limits), refresh token stored server-side that can read the whole inbox | More moving parts, more invasive than Apps Script for the same inbox |
| IMAP + app password | Free, no domain | App password (needs 2-Step Verification) stored server-side, a poller to run somewhere, full mailbox access for whoever holds it | Worst credential story; skipped |
| Cloudflare Email Routing | Free + domain | Only forwarded mail, HMAC secret in the Worker | Best if you already own a domain; instant delivery |

Apps Script quotas are a non-issue at receipt volume (UrlFetch is
20,000 calls/day on a consumer account; we use one per email).
Polling delay is up to ~5 minutes, which is fine for receipts.

## A. Free Gmail setup (Jonathan, ~10 minutes)

1. **Supabase**: Dashboard -> SQL Editor -> paste schema.sql section 17
   (from `-- 17. Forwarding-address`) -> Run. (Skip if already done.)
2. **Vercel env**: `EMAIL_INBOUND_SECRET` = a long random string
   (e.g. `openssl rand -hex 32`). Redeploy after adding.
   `NEXT_PUBLIC_EMAIL_IMPORT_DOMAIN` is only needed for path B.
3. **Dedicated Gmail**: create a free account just for receipts
   (e.g. `jonathan.receipts@gmail.com`), turn on 2-Step Verification.
   Don't use it for anything else.
4. **App tokens**: in the app, Settings -> Email receipt import ->
   Create Personal token (while Personal account is active), copy it;
   repeat for Business while Business is active. Shown once; Rotate
   issues a new one and kills the old.
5. **Apps Script**: signed into the *dedicated* account, open
   script.google.com -> New project -> paste
   `scripts/gmail-receipts-apps-script.gs`. Then Project Settings
   (gear icon) -> Script Properties, add:
   - `WEBHOOK_URL` = `https://receipt-tracker-alpha.vercel.app/api/email-inbound`
   - `EMAIL_INBOUND_SECRET` = same value as Vercel
   - `PERSONAL_TOKEN` = token from step 4
   - `BUSINESS_TOKEN` = business token (optional)
6. **Authorize + trigger**: in the editor pick `setup` -> Run, approve
   the Gmail permission (it's your own script in your own account).
   That creates the labels and a 5-minute polling trigger.
7. **Test**: forward any receipt email to the dedicated inbox, run
   `pollReceipts` manually once, then check Settings -> Preview queue
   in the app. The message gets a `receipts-processed` label and is
   archived in the dedicated inbox.
8. **Personal vs Business routing (optional)**: forward personal
   receipts to `yourinbox+personal@gmail.com` and business ones to
   `yourinbox+business@gmail.com`. In the dedicated inbox add filters:
   `to:yourinbox+personal@gmail.com` -> label `receipts-personal`,
   skip inbox; same for business. Unlabeled mail goes to Personal.
9. **Auto-forward from your main Gmail (optional)**: main Gmail
   Settings -> Forwarding -> add the dedicated address (confirm the
   code that arrives in the dedicated inbox), then Filters -> from
   your receipt senders (Amazon, Costco...) -> Forward to it. Put
   your main Gmail in each token's sender allowlist in the app so
   only your forwards are accepted. Note Gmail auto-forward keeps
   the merchant as From; the allowlist also matches forwarding
   headers, so your address still passes.

Processed mail stays in the dedicated inbox under
`receipts-processed`; delete it whenever, the app already has the
parsed receipt (and attachment, if any). A message the app rejects
permanently (bad token, sender not allowlisted) gets
`receipts-failed` and stops retrying; remove that label after fixing
the cause to retry. Server errors retry on the next poll, and the
app dedupes by Message-ID, so a repost never double-imports.

## B. Cloudflare domain setup

Free inbound options checked Dec 2026:

| Option | Free inbound | Domain needed | Notes |
|---|---|---|---|
| **Cloudflare Email Routing + Worker** | Unlimited, 25 MiB/msg | Yes, domain on Cloudflare DNS | Chosen for this path. Worker free plan CPU is tiny (10ms) but ours only signs + POSTs |
| Resend inbound | 3,000/mo, 100/day, 3 inboxes | Yes | Good fallback; webhook shape differs, relay would need adapting |
| Mailgun Routes | 100/day, 1 route | Yes | 1 route is enough with token-in-address |
| Postmark inbound | Not on Free/Basic, Pro $16.50/mo | No (hosted address) | Paid, skipped |

1. Supabase section 17 + Vercel `EMAIL_INBOUND_SECRET` as above, plus
   `NEXT_PUBLIC_EMAIL_IMPORT_DOMAIN` = your domain, e.g.
   `receipts.example.com`. Redeploy.
2. **Cloudflare**: add your domain (free plan), point registrar
   nameservers at Cloudflare. Email -> Email Routing -> enable (adds
   MX + SPF automatically). Use a subdomain like
   `receipts.example.com` if the root domain already receives mail
   elsewhere, so existing mail is untouched.
3. **Worker**: Workers & Pages -> Create Worker -> paste
   `workers/cloudflare-email-inbound.js` -> Deploy. Settings ->
   Variables: `EMAIL_INBOUND_SECRET` (same value, as a secret) and
   `APP_WEBHOOK_URL` =
   `https://receipt-tracker-alpha.vercel.app/api/email-inbound`.
4. **Routing rule**: Email Routing -> Routing rules -> Catch-all ->
   Send to Worker. Unknown tokens are rejected by the app.
5. **App**: create Personal/Business tokens as in A step 4; your
   forwarding addresses are `receipts+<token>@your-domain`.
6. **Gmail auto-forward (optional)**: as in A step 9, forwarding to
   the token address instead.

## Security

- Token is 64 hex chars, stored only as SHA-256 hash in the DB.
- Webhook requires HMAC-SHA256 signature + timestamp (10 min window).
  The secret lives in Vercel env and in the Apps Script properties
  (path A) or Worker secrets (path B) - nowhere else.
- Sender allowlist per token (matches From or forwarding headers).
- Caps: 30/hour and 100/day per token, 12 MB webhook, attachment
  stored only if PDF/image under ~3.5 MB, dedupe by Message-ID.
- Auto-save only for confident deterministic parses; everything else
  waits for your tap in the preview queue.
- Path A blast radius: the dedicated inbox only ever contains
  receipts you forwarded. Even a full compromise of that account
  exposes no other mail, and rotating the token + secret in the app
  and script cuts it off.
