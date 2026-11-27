/**
 * Live Scenario 4 Test: Starter account fires 20 generation requests at the same instant.
 * Expected: Exactly 3 accepted (202), exactly 17 rejected (429 parallel_limit_reached).
 *
 * Usage:
 *   node tests/live-scenario4.js
 *   API_KEY=sk_test_... node tests/live-scenario4.js
 */

const BASE_URL = process.env.BASE_URL || 'http://localhost:5000';

async function getOrCreateStarterKey() {
  if (process.env.API_KEY) {
    console.log(`Using provided API_KEY: ${process.env.API_KEY.slice(0, 16)}...`);
    return process.env.API_KEY;
  }

  const email = `scen4_live_${Date.now()}@soundverse.ai`;
  const password = 'DemoPassword123!';
  console.log(`Creating fresh Starter account (${email})...`);

  const signupRes = await fetch(`${BASE_URL}/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!signupRes.ok) {
    throw new Error(`Signup failed (${signupRes.status}): ${await signupRes.text()}`);
  }

  const loginRes = await fetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const loginData = await loginRes.json();
  if (!loginRes.ok || !loginData.token) {
    throw new Error(`Login failed (${loginRes.status}): ${JSON.stringify(loginData)}`);
  }

  // Ensure Starter plan (parallel_generations = 3)
  await fetch(`${BASE_URL}/dashboard/plan`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${loginData.token}`,
    },
    body: JSON.stringify({ plan: 'starter' }),
  });

  const keyRes = await fetch(`${BASE_URL}/dashboard/keys`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${loginData.token}`,
    },
    body: JSON.stringify({
      name: 'Live Scenario 4 Test Key',
      mode: 'test',
      scopes: ['generations:write', 'generations:read'],
    }),
  });
  const keyData = await keyRes.json();
  if (!keyRes.ok || !keyData.secret) {
    throw new Error(`Key creation failed (${keyRes.status}): ${JSON.stringify(keyData)}`);
  }

  console.log(`Created API key: ${keyData.key.key_prefix}... (Starter plan, parallel limit = 3)\n`);
  return keyData.secret;
}

async function run() {
  console.log(`🚀 Firing 20 concurrent POST /v1/generations requests against ${BASE_URL}...\n`);
  const apiKey = await getOrCreateStarterKey();

  const start = Date.now();
  const requests = Array.from({ length: 20 }, (_, i) =>
    fetch(`${BASE_URL}/v1/generations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        prompt: `Live concurrent scenario 4 track #${i + 1}`,
        duration_sec: 15,
        license: 'royalty_free',
      }),
    }).then(async (res) => ({
      index: i + 1,
      status: res.status,
      body: await res.json().catch(() => ({})),
    }))
  );

  const results = await Promise.all(requests);
  const elapsed = Date.now() - start;

  const accepted = results.filter((r) => r.status === 202);
  const rejected = results.filter((r) => r.status === 429 && r.body?.error?.code === 'parallel_limit_reached');
  const other = results.filter((r) => r.status !== 202 && !(r.status === 429 && r.body?.error?.code === 'parallel_limit_reached'));

  console.log(`Completed 20 requests in ${elapsed}ms:`);
  console.log(`  ✅ 202 Accepted:                  ${accepted.length}`);
  console.log(`  🛑 429 parallel_limit_reached:    ${rejected.length}`);
  if (other.length > 0) {
    console.log(`  ⚠️  Other responses:              ${other.length}`, other.map((o) => `${o.status}:${o.body?.error?.code}`));
  }

  if (accepted.length === 3 && rejected.length === 17) {
    console.log('\n🎉 PASS: Scenario 4 live concurrency limit enforced (3 accepted, 17 rejected).');
    process.exit(0);
  } else {
    console.error('\n❌ FAIL: Expected 3 accepted and 17 rejected.');
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('❌ Error:', err.message);
  process.exit(1);
});
