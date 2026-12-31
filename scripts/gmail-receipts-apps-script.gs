/**
 * Receipt Tracker - free Gmail inbox importer (Google Apps Script)
 *
 * Runs inside a DEDICATED Gmail account (not your main one). You forward
 * receipt emails to that inbox; this script polls it every few minutes
 * and POSTs each message, HMAC-signed, to the app's existing webhook
 * (/api/email-inbound). No domain, no Gmail OAuth in the app, no IMAP
 * password stored anywhere. Only mail forwarded to the dedicated inbox
 * is ever read.
 *
 * Setup (full walkthrough in docs/email-forwarding.md):
 * 1. Create a free Gmail just for receipts, turn on 2-Step Verification.
 * 2. In that account go to script.google.com -> New project, delete the
 *    placeholder code, paste this whole file.
 * 3. Project Settings (gear) -> Script Properties, add:
 *      WEBHOOK_URL          https://receipt-tracker-alpha.vercel.app/api/email-inbound
 *      EMAIL_INBOUND_SECRET same random secret as Vercel env
 *      PERSONAL_TOKEN       token from app Settings -> Email receipt
 *                           import -> Create Personal (shown once)
 *      BUSINESS_TOKEN       optional, same for Business
 * 4. Run setup() once and approve the Gmail permission. It creates the
 *    labels and a 5-minute trigger.
 * 5. Forward a receipt to the dedicated inbox. Optional routing:
 *    forward personal receipts to  yourinbox+personal@gmail.com  and
 *    business ones to  yourinbox+business@gmail.com, with Gmail filters
 *    in the dedicated inbox labeling them receipts-personal /
 *    receipts-business. Unlabeled mail uses PERSONAL_TOKEN.
 */

var LABELS = {
  personal: 'receipts-personal',
  business: 'receipts-business',
  processed: 'receipts-processed',
  failed: 'receipts-failed'
};
var MAX_PER_RUN = 20;          // messages per label per run
var MAX_RAW_CHARS = 11000000;  // stay under the webhook's 12 MB cap

function setup() {
  Object.keys(LABELS).forEach(function (k) { getOrCreateLabel_(LABELS[k]); });
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'pollReceipts') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('pollReceipts').timeBased().everyMinutes(5).create();
  Logger.log('Labels + 5-minute trigger ready. Forward a receipt, then run pollReceipts to test now.');
}

function pollReceipts() {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('WEBHOOK_URL');
  var secret = props.getProperty('EMAIL_INBOUND_SECRET');
  if (!url || !secret) throw new Error('Set WEBHOOK_URL and EMAIL_INBOUND_SECRET in Script Properties first.');

  var routes = [
    { label: LABELS.personal, token: props.getProperty('PERSONAL_TOKEN') },
    { label: LABELS.business, token: props.getProperty('BUSINESS_TOKEN') }
  ];
  var done = {}; // message id -> true, so a message in both labels posts once
  var sent = 0;

  routes.forEach(function (route) {
    if (!route.token) return;
    var query = 'label:' + route.label +
      ' -label:' + LABELS.processed + ' -label:' + LABELS.failed + ' newer_than:60d';
    GmailApp.search(query, 0, MAX_PER_RUN).forEach(function (thread) {
      thread.getMessages().forEach(function (msg) {
        if (done[msg.getId()]) return;
        done[msg.getId()] = true;
        if (sendOne_(url, secret, route.token, msg)) sent++;
      });
    });
  });

  // Anything forwarded without a personal/business label -> Personal.
  var personal = props.getProperty('PERSONAL_TOKEN');
  if (personal) {
    var q = 'in:inbox -label:' + LABELS.personal + ' -label:' + LABELS.business +
      ' -label:' + LABELS.processed + ' -label:' + LABELS.failed + ' newer_than:60d';
    GmailApp.search(q, 0, MAX_PER_RUN).forEach(function (thread) {
      thread.getMessages().forEach(function (msg) {
        if (done[msg.getId()]) return;
        done[msg.getId()] = true;
        if (sendOne_(url, secret, personal, msg)) sent++;
      });
    });
  }
  Logger.log('Posted ' + sent + ' receipt email(s).');
}

function sendOne_(url, secret, token, msg) {
  var raw = '';
  try { raw = msg.getRawContent(); } catch (e) { raw = ''; }

  var payload;
  if (raw && raw.length <= MAX_RAW_CHARS) {
    // Raw .eml: the app parses body + attachments itself, exactly like
    // the Cloudflare path. The synthetic recipient carries the token
    // that identifies Personal vs Business.
    payload = {
      to: 'receipts+' + token + '@gmail-import',
      from: msg.getFrom(),
      subject: msg.getSubject(),
      raw: raw
    };
  } else {
    // Oversized (big attachments): send text + capped attachments.
    var attachments = msg.getAttachments().slice(0, 5).map(function (a) {
      var bytes = a.getBytes();
      return {
        name: a.getName(),
        mimeType: a.getContentType(),
        base64: bytes.length <= 2600000 ? Utilities.base64Encode(bytes) : ''
      };
    }).filter(function (a) { return a.base64; });
    payload = {
      to: 'receipts+' + token + '@gmail-import',
      from: msg.getFrom(),
      subject: msg.getSubject(),
      text: msg.getPlainBody(),
      message_id: extractMessageId_(raw),
      attachments: attachments
    };
  }

  var body = JSON.stringify(payload);
  var ts = String(Math.floor(Date.now() / 1000));
  var sigBytes = Utilities.computeHmacSha256Signature(ts + '.' + body, secret);
  var sig = sigBytes.map(function (b) {
    return ('0' + (b & 0xff).toString(16)).slice(-2);
  }).join('');

  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-timestamp': ts, 'x-signature': 'sha256=' + sig },
    payload: body,
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();

  if (code >= 200 && code < 300) {
    // Includes server-side Message-ID dedupe, so reposting is safe.
    msg.getThread().addLabel(getOrCreateLabel_(LABELS.processed));
    msg.markRead();
    msg.getThread().moveToArchive();
    return true;
  }
  Logger.log('Webhook ' + code + ' for "' + msg.getSubject() + '": ' + res.getContentText());
  if (code >= 400 && code < 500 && code !== 429) {
    // Permanent rejection (bad token, sender not allowlisted...).
    // Label it so we stop retrying; remove the label to try again
    // after fixing the cause.
    msg.getThread().addLabel(getOrCreateLabel_(LABELS.failed));
  }
  // 5xx / 429: leave unlabeled, next run retries.
  return false;
}

function extractMessageId_(raw) {
  var m = /^\s*Message-ID:\s*(.+)$/im.exec(raw || '');
  return m ? m[1].trim() : '';
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}
