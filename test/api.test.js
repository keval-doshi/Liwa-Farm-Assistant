'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const { createServer } = require('../src/server');
const { JsonStore } = require('../src/store');

const farmDetails = {
  name: 'Test farm',
  phone: '+971501234567',
  latitude: 23.65,
  longitude: 53.72,
  areaHa: 1,
  cropCoefficient: 0.9,
  irrigationEfficiency: 0.85,
  wellEc: 8,
  roEc: 0.5,
  targetEc: 2,
  baselineDailyLitres: 100_000,
};

test('protects farm data and provides advice, pickup routes, and idempotent daily delivery', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'liwa-assistant-'));
  const sentMessages = [];
  const server = createServer({
    token: 'test-token',
    webhookSecret: 'webhook-secret',
    webhookVerifyToken: 'verify-token',
    store: new JsonStore(path.join(directory, 'state.json')),
    weatherProvider: async () => ({
      date: '2026-12-11',
      et0Mm: 8,
      precipitationMm: 0,
    }),
    messageSender: async (message) => sentMessages.push(message),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const request = (url, options = {}) => fetch(`${baseUrl}${url}`, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });

  assert.equal((await request('/pickups/routes')).status, 401);
  assert.equal((await request('/pickups/routes', {
    headers: { authorization: 'Bearer' + ' '.repeat(10_000) + 'x' },
  })).status, 401);
  const verification = await fetch(`${baseUrl}/webhook?hub.mode=subscribe&hub.verify_token=verify-token&hub.challenge=challenge`);
  assert.equal(await verification.text(), 'challenge');

  const headers = { authorization: 'Bearer' + ' test-token' };
  const farmResponse = await request('/farms', {
    method: 'POST',
    headers,
    body: JSON.stringify(farmDetails),
  });
  assert.equal(farmResponse.status, 201);
  const farm = await farmResponse.json();

  const postWebhook = async (message) => {
    const body = JSON.stringify({ entry: [{ changes: [{ value: { messages: [message] } }] }] });
    const signature = createHmac('sha256', 'webhook-secret').update(body).digest('hex');
    return fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': `sha256=${signature}` },
      body,
    });
  };
  assert.equal((await postWebhook({
    id: 'wamid.ec-reading',
    from: farmDetails.phone.slice(1),
    type: 'text',
    text: { body: 'EC 6.5' },
  })).status, 200);

  const adviceResponse = await request(`/farms/${farm.id}/advice`, { headers });
  assert.equal(adviceResponse.status, 200);
  const advice = await adviceResponse.json();
  assert.equal(advice.irrigation.litresPerDay, 84_706);
  assert.match(advice.message, /well water \+ .* RO water/);

  const pickupResponse = await request('/pickups', {
    method: 'POST',
    headers,
    body: JSON.stringify({ farmId: farm.id, pickupDate: '2026-12-12', kilograms: 35 }),
  });
  assert.equal(pickupResponse.status, 201);
  const pickupResult = await pickupResponse.json();
  assert.equal(pickupResult.routes[0].totalKg, 35);

  const pickupMessage = {
    id: 'wamid.pickup',
    from: farmDetails.phone.slice(1),
    type: 'text',
    text: { body: 'PICKUP 2026-12-12 10' },
  };
  assert.equal((await postWebhook(pickupMessage)).status, 200);
  assert.equal((await postWebhook(pickupMessage)).status, 200);
  const routeResponse = await request('/pickups/routes?date=2026-12-12', { headers });
  assert.equal((await routeResponse.json())[0].totalKg, 45);

  const invalidSignature = await fetch(`${baseUrl}/webhook`, {
    method: 'POST',
    headers: { 'x-hub-signature-256': 'sha256=invalid' },
    body: '{}',
  });
  assert.equal(invalidSignature.status, 401);

  const waterLogResponse = await request('/water-logs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ farmId: farm.id, date: '2026-12-11', litres: 80_000 }),
  });
  assert.equal(waterLogResponse.status, 201);

  const invalidCollectionResponse = await request(`/pickups/${pickupResult.pickup.id}/collection`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ collectionDate: '2026-12-11', collectedKg: 30 }),
  });
  assert.equal(invalidCollectionResponse.status, 400);

  const collectionResponse = await request(`/pickups/${pickupResult.pickup.id}/collection`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ collectionDate: '2026-12-12', collectedKg: 30 }),
  });
  assert.equal(collectionResponse.status, 200);

  const impactResponse = await request('/impact/weekly?startDate=2026-12-07', { headers });
  assert.equal(impactResponse.status, 200);
  const impact = await impactResponse.json();
  assert.equal(impact.farms[0].savedLitres, 20_000);
  assert.equal(impact.farms[0].recordedDays, 1);
  assert.equal(impact.totalFrondsCollectedKg, 30);
  const outstandingRoutes = await (await request('/pickups/routes?date=2026-12-12', { headers })).json();
  assert.equal(outstandingRoutes[0].totalKg, 15);

  const firstDailyRun = await (await request('/daily/run', { method: 'POST', headers })).json();
  const secondDailyRun = await (await request('/daily/run', { method: 'POST', headers })).json();
  assert.equal(firstDailyRun.results[0].status, 'sent');
  assert.equal(secondDailyRun.results[0].status, 'already-sent');
  assert.equal(sentMessages.length, 3);
  assert.equal(sentMessages[2].to, farmDetails.phone);
});

test('rejects invalid farm settings before saving', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'liwa-assistant-'));
  const server = createServer({
    token: 'test-token',
    store: new JsonStore(path.join(directory, 'state.json')),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/farms`, {
    method: 'POST',
    headers: { authorization: 'Bearer' + ' test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ ...farmDetails, effectiveRainFraction: 2 }),
  });
  assert.equal(response.status, 400);
});
