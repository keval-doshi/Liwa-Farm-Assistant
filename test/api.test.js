'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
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
};

test('protects farm data and provides advice, pickup routes, and idempotent daily delivery', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'liwa-assistant-'));
  const sentMessages = [];
  const server = createServer({
    token: 'test-token',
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

  const headers = { authorization: 'Bearer' + ' test-token' };
  const farmResponse = await request('/farms', {
    method: 'POST',
    headers,
    body: JSON.stringify(farmDetails),
  });
  assert.equal(farmResponse.status, 201);
  const farm = await farmResponse.json();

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

  const firstDailyRun = await (await request('/daily/run', { method: 'POST', headers })).json();
  const secondDailyRun = await (await request('/daily/run', { method: 'POST', headers })).json();
  assert.equal(firstDailyRun.results[0].status, 'sent');
  assert.equal(secondDailyRun.results[0].status, 'already-sent');
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].to, farmDetails.phone);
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
