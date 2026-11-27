/**
 * Live Webhook Arriving & Verification Test (No ngrok required)
 *
 * Automatically provisions a temporary public HTTPS endpoint via webhook.site,
 * registers it on your live server (keeping SSRF protection intact), triggers a
 * test generation, waits for the webhook delivery, and verifies the HMAC-SHA256
 * X-Webhook-Signature header and timestamp freshness (< 300s).
 *
 * Usage:
 *   npm run test:live:webhook
 *   # or: node tests/live-webhook.js
 */

const crypto = require('crypto');

const BASE_URL = process.env.BASE_URL || 'http://localhost:5000';

function verifySignature(rawBody, sigHeader, secret) {
  if (!sigHeader || !secret) return { valid: false, reason: 'Missing signature header or secret' };

  const parts = Object.fromEntries(sigHeader.split(',').map((p) => p.split('=')));
  const timestamp = parts.t;
  const v1 = parts.v1;
  if (!timestamp || !v1) return { valid: false, reason: 'Malformed X-Webhook-Signature header' };

  const ageSec = Math.floor(Date.now() / 1000) - Number(timestamp);
  if (Math.abs(ageSec) > 300) {
    return { valid: false, reason: `Timestamp outside 300s replay window (age=${ageSec}s)` };
  }

  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  try {
    const match = crypto.timingSafeEqual(Buffer.from(v1, 'hex'), Buffer.from(expected, 'hex'));
    return match ? { valid: true, ageSec, timestamp } : { valid: false, reason: 'HMAC digest mismatch' };
  } catch {
    return { valid: false, reason: 'Invalid hex signature' };
  }
}

async function run() {
  console.log('1) Provisioning temporary public webhook URL via webhook.site...');
  const tokenRes = await fetch('https://webhook.site/token', { method: 'POST' });
  if (!tokenRes.ok) {
    throw new Error(`Failed to create webhook.site token (${tokenRes.status})`);
  }
  const { uuid: whUuid } = await tokenRes.json();
  const webhookUrl = `https://webhook.site/${whUuid}`;
  console.log(`   Webhook URL:  ${webhookUrl}`);
  console.log(`   Inspector UI: https://webhook.site/#!/view/${whUuid}\n`);

  console.log(`2) Creating fresh account & API key on ${BASE_URL}...`);
  const email = `wh_live_${Date.now()}@soundverse.ai`;
  const password = 'DemoPassword123!';

  const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!signupRes.ok) throw new Error(`Signup failed (${signupRes.status})`);

  const loginRes = await fetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const { token } = await loginRes.json();

  const keyRes = await fetch(`${BASE_URL}/dashboard/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name: 'Webhook Live Key', mode: 'test', scopes: ['generations:write', 'generations:read'] }),
  });
  const { secret: apiKey } = await keyRes.json();
  console.log(`   API Key ready.\n`);

  console.log('3) Registering webhook endpoint...');
  const epRes = await fetch(`${BASE_URL}/v1/webhook_endpoints`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ url: webhookUrl, events: ['generation.completed', 'generation.failed'] }),
  });
  const epData = await epRes.json();
  if (!epRes.ok) {
    throw new Error(`Failed to register webhook (${epRes.status}): ${JSON.stringify(epData)}`);
  }
  const signingSecret = epData.secret_display;
  console.log(`   Endpoint ID:    ${epData.id}`);
  console.log(`   Signing Secret: ${signingSecret}\n`);

  console.log('4) Triggering test generation...');
  const genRes = await fetch(`${BASE_URL}/v1/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ prompt: 'Live webhook verification track', duration_sec: 10, license: 'royalty_free' }),
  });
  const genData = await genRes.json();
  if (!genRes.ok) throw new Error(`Generation failed (${genRes.status}): ${JSON.stringify(genData)}`);
  console.log(`   Generation ${genData.id} queued (${genRes.status}). Waiting for webhook delivery...\n`);

  const deadline = Date.now() + 30000;
  let delivered = null;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    const pollRes = await fetch(`https://webhook.site/token/${whUuid}/requests?sorting=newest`);
    if (!pollRes.ok) continue;
    const pollData = await pollRes.json();
    if (pollData.data && pollData.data.length > 0) {
      delivered = pollData.data[0];
      break;
    }
  }

  if (!delivered) {
    throw new Error('Timed out after 30s waiting for webhook delivery.');
  }

  const headers = delivered.headers || {};
  const sigHeader = (headers['x-webhook-signature'] || [])[0];
  const deliveryId = (headers['x-webhook-id'] || [])[0];
  const rawBody = delivered.content;

  console.log('5) Webhook arrived!');
  console.log(`   X-Webhook-Id:        ${deliveryId}`);
  console.log(`   X-Webhook-Signature: ${sigHeader}`);
  console.log(`   Payload:             ${rawBody}\n`);

  const check = verifySignature(rawBody, sigHeader, signingSecret);
  if (check.valid) {
    console.log(`🎉 PASS: Signature verified (HMAC-SHA256) and fresh (age=${check.ageSec}s).`);
    process.exit(0);
  } else {
    console.error(`❌ FAIL: Verification failed — ${check.reason}`);
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('❌ Error:', err.message);
  process.exit(1);
});
