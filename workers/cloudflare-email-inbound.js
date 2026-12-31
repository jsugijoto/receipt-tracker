// Cloudflare Email Worker: forwards receipt mail to the app webhook.
// Deploy: Cloudflare dashboard -> Workers -> create, paste this, set
// secrets EMAIL_INBOUND_SECRET (same as Vercel env) and APP_WEBHOOK_URL
// (https://receipt-tracker-alpha.vercel.app/api/email-inbound), then
// Email Routing -> catch-all (or receipts+* rule) -> Send to Worker.
export default {
  async email(message, env) {
    const raw = await new Response(message.raw).text();
    const body = JSON.stringify({
      to: message.to, from: message.from,
      subject: message.headers.get('subject') || '', raw,
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(env.EMAIL_INBOUND_SECRET),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${body}`));
    const sig = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const res = await fetch(env.APP_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': `sha256=${sig}` },
      body,
    });
    if (!res.ok) message.setReject(`receipt import failed: ${res.status}`);
  },
};
