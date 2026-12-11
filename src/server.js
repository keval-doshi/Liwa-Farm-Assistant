'use strict';

const http = require('node:http');
const { timingSafeEqual, randomUUID, createHmac } = require('node:crypto');
const {
  calculateBlend,
  calculateIrrigation,
  formatAdvice,
  groupPickups,
} = require('./assistant');
const { JsonStore } = require('./store');
const { getDailyWeather } = require('./weather');
const { sendWhatsAppMessage } = require('./whatsapp');

const MAX_BODY_BYTES = 16 * 1024;
const PHONE_PATTERN = /^\+?[1-9]\d{7,14}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isDate(value) {
  return typeof value === 'string' && DATE_PATTERN.test(value)
    && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
}

function authorized(request, token) {
  const authorization = request.headers.authorization;
  if (typeof authorization !== 'string') return false;
  const separator = authorization.indexOf(' ');
  if (separator < 0 || authorization.indexOf(' ', separator + 1) >= 0
      || authorization.slice(0, separator).toLowerCase() !== 'bearer') return false;
  const supplied = authorization.slice(separator + 1);
  return constantTimeEqual(token, supplied);
}

function constantTimeEqual(first, second) {
  if (typeof first !== 'string' || typeof second !== 'string') return false;
  const firstBuffer = Buffer.from(first);
  const secondBuffer = Buffer.from(second);
  return firstBuffer.length === secondBuffer.length
    && timingSafeEqual(firstBuffer, secondBuffer);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body is too large'), { statusCode: 413 }));
        request.destroy();
      }
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 }));
      }
    });
    request.on('error', reject);
  });
}

function readRawBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body is too large'), { statusCode: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function validSignature(rawBody, signature, secret) {
  if (!secret || typeof signature !== 'string') return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`);
  const supplied = Buffer.from(signature);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

function sendJson(response, statusCode, value) {
  response.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function validateFarm(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('Farm details must be a JSON object'), { statusCode: 400 });
  }
  const textFields = ['name', 'phone'];
  for (const field of textFields) {
    if (typeof input[field] !== 'string' || input[field].trim().length === 0
        || input[field].length > 120) {
      throw Object.assign(new Error(`${field} is required`), { statusCode: 400 });
    }
  }
  if (!PHONE_PATTERN.test(input.phone)) {
    throw Object.assign(new Error('phone must use international format'), { statusCode: 400 });
  }
  const fields = [
    'latitude', 'longitude', 'areaHa', 'cropCoefficient', 'irrigationEfficiency',
    'wellEc', 'roEc', 'targetEc', 'baselineDailyLitres',
  ];
  for (const field of fields) {
    if (typeof input[field] !== 'number' || !Number.isFinite(input[field])) {
      throw Object.assign(new Error(`${field} must be a finite number`), { statusCode: 400 });
    }
  }
  if (input.latitude < -90 || input.latitude > 90 || input.longitude < -180 || input.longitude > 180) {
    throw Object.assign(new Error('latitude or longitude is out of range'), { statusCode: 400 });
  }
  if (input.baselineDailyLitres < 0 || input.baselineDailyLitres > 10_000_000) {
    throw Object.assign(new Error('baselineDailyLitres must be between 0 and 10000000'), { statusCode: 400 });
  }
  if (input.irrigationEfficiency > 1 || input.irrigationEfficiency <= 0) {
    throw Object.assign(new Error('irrigationEfficiency must be greater than 0 and at most 1'), { statusCode: 400 });
  }
  const effectiveRainFraction = input.effectiveRainFraction ?? 0.8;
  if (typeof effectiveRainFraction !== 'number' || !Number.isFinite(effectiveRainFraction)
      || effectiveRainFraction < 0 || effectiveRainFraction > 1) {
    throw Object.assign(new Error('effectiveRainFraction must be between 0 and 1'), { statusCode: 400 });
  }
  try {
    calculateIrrigation({
      areaHa: input.areaHa,
      et0Mm: 0,
      cropCoefficient: input.cropCoefficient,
      irrigationEfficiency: input.irrigationEfficiency,
    });
    calculateBlend({
      litresPerDay: 0,
      wellEc: input.wellEc,
      roEc: input.roEc,
      targetEc: input.targetEc,
    });
  } catch (error) {
    throw Object.assign(error, { statusCode: 400 });
  }
  return {
    id: randomUUID(),
    name: input.name.trim(),
    phone: input.phone,
    latitude: input.latitude,
    longitude: input.longitude,
    areaHa: input.areaHa,
    cropCoefficient: input.cropCoefficient,
    irrigationEfficiency: input.irrigationEfficiency,
    wellEc: input.wellEc,
    roEc: input.roEc,
    targetEc: input.targetEc,
    baselineDailyLitres: input.baselineDailyLitres,
    effectiveRainFraction,
  };
}

function createAdvice(farm, weather) {
  const effectiveRainMm = weather.precipitationMm * farm.effectiveRainFraction;
  const irrigation = calculateIrrigation({
    areaHa: farm.areaHa,
    et0Mm: weather.et0Mm,
    cropCoefficient: farm.cropCoefficient,
    effectiveRainMm,
    irrigationEfficiency: farm.irrigationEfficiency,
  });
  const blend = calculateBlend({
    litresPerDay: irrigation.litresPerDay,
    wellEc: farm.wellEc,
    roEc: farm.roEc,
    targetEc: farm.targetEc,
  });
  return {
    farmId: farm.id,
    date: weather.date,
    et0Mm: weather.et0Mm,
    precipitationMm: weather.precipitationMm,
    effectiveRainMm,
    irrigation,
    blend,
    message: formatAdvice({ date: weather.date, irrigation, blend }),
  };
}

function createServer({
  token = process.env.API_TOKEN,
  webhookSecret = process.env.WHATSAPP_APP_SECRET,
  webhookVerifyToken = process.env.WHATSAPP_VERIFY_TOKEN,
  store = new JsonStore(process.env.DATA_FILE || './data/state.json'),
  weatherProvider = getDailyWeather,
  messageSender = sendWhatsAppMessage,
} = {}) {
  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (request.method === 'GET' && url.pathname === '/health') {
        return sendJson(response, 200, { status: 'ok' });
      }

      if (request.method === 'GET' && url.pathname === '/webhook') {
        const mode = url.searchParams.get('hub.mode');
        const suppliedToken = url.searchParams.get('hub.verify_token');
        const challenge = url.searchParams.get('hub.challenge');
        if (mode === 'subscribe' && constantTimeEqual(suppliedToken, webhookVerifyToken) && challenge) {
          response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          return response.end(challenge);
        }
        return sendJson(response, 403, { error: 'Webhook verification failed' });
      }

      if (request.method === 'POST' && url.pathname === '/webhook') {
        const rawBody = await readRawBody(request);
        if (!validSignature(rawBody, request.headers['x-hub-signature-256'], webhookSecret)) {
          return sendJson(response, 401, { error: 'Invalid webhook signature' });
        }
        let payload;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          return sendJson(response, 400, { error: 'Webhook body must be valid JSON' });
        }
        if (!payload || !Array.isArray(payload.entry)) {
          return sendJson(response, 400, { error: 'Webhook body must contain an entry array' });
        }
        const messages = payload.entry
          .flatMap((entry) => entry.changes || [])
          .flatMap((change) => change.value?.messages || []);
        for (const message of messages) {
          await processWhatsAppMessage(message, store, messageSender);
        }
        return sendJson(response, 200, { status: 'received' });
      }

      if (!authorized(request, token)) {
        return sendJson(response, token ? 401 : 503, { error: token ? 'Unauthorized' : 'API_TOKEN is not configured' });
      }

      if (request.method === 'POST' && url.pathname === '/farms') {
        const farm = validateFarm(await readBody(request));
        await store.transact((state) => state.farms.push(farm));
        return sendJson(response, 201, farm);
      }

      const adviceMatch = url.pathname.match(/^\/farms\/([0-9a-f-]+)\/advice$/i);
      if (adviceMatch && ['GET', 'POST'].includes(request.method)) {
        const state = await store.read();
        const farm = state.farms.find((entry) => entry.id === adviceMatch[1]);
        if (!farm) return sendJson(response, 404, { error: 'Farm not found' });
        const advice = createAdvice(farm, await weatherProvider(farm));
        if (request.method === 'POST') await messageSender({ to: farm.phone, text: advice.message });
        return sendJson(response, 200, advice);
      }

      if (request.method === 'POST' && url.pathname === '/pickups') {
        const input = await readBody(request);
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          return sendJson(response, 400, { error: 'Pickup details must be a JSON object' });
        }
        const state = await store.read();
        const farm = state.farms.find((entry) => entry.id === input.farmId);
        if (!farm) return sendJson(response, 404, { error: 'Farm not found' });
        if (!isDate(input.pickupDate) || typeof input.kilograms !== 'number'
            || !Number.isFinite(input.kilograms) || input.kilograms <= 0
            || input.kilograms > 100_000) {
          return sendJson(response, 400, { error: 'pickupDate and a positive kilograms value are required' });
        }
        const pickup = {
          id: randomUUID(),
          farmId: farm.id,
          pickupDate: input.pickupDate,
          kilograms: input.kilograms,
        };
        await store.transact((current) => current.pickups.push(pickup));
        const updated = await store.read();
        return sendJson(response, 201, {
          pickup,
          routes: groupPickups(updated.pickups, updated.farms)
            .filter((route) => route.pickupDate === pickup.pickupDate),
        });
      }

      const collectionMatch = url.pathname.match(/^\/pickups\/([0-9a-f-]+)\/collection$/i);
      if (request.method === 'POST' && collectionMatch) {
        const input = await readBody(request);
        if (!input || typeof input !== 'object' || Array.isArray(input)
            || typeof input.collectedKg !== 'number' || !Number.isFinite(input.collectedKg)
            || input.collectedKg < 0 || !isDate(input.collectionDate)) {
          return sendJson(response, 400, { error: 'collectionDate and a non-negative collectedKg value are required' });
        }
        let updatedPickup;
        await store.transact((state) => {
          const pickup = state.pickups.find((entry) => entry.id === collectionMatch[1]);
          if (!pickup) return;
          if (input.collectionDate < pickup.pickupDate) {
            throw Object.assign(new Error('collectionDate cannot be before the requested pickup date'), { statusCode: 400 });
          }
          if (input.collectedKg > pickup.kilograms) {
            throw Object.assign(new Error('collectedKg cannot exceed the booked quantity'), { statusCode: 400 });
          }
          pickup.collectedKg = input.collectedKg;
          pickup.collectionDate = input.collectionDate;
          updatedPickup = pickup;
        });
        return updatedPickup
          ? sendJson(response, 200, updatedPickup)
          : sendJson(response, 404, { error: 'Pickup not found' });
      }

      if (request.method === 'GET' && url.pathname === '/pickups/routes') {
        const state = await store.read();
        const routes = groupPickups(state.pickups, state.farms);
        const date = url.searchParams.get('date');
        if (date && !isDate(date)) return sendJson(response, 400, { error: 'date must use YYYY-MM-DD format' });
        return sendJson(response, 200, date ? routes.filter((route) => route.pickupDate === date) : routes);
      }

      if (request.method === 'POST' && url.pathname === '/water-logs') {
        const input = await readBody(request);
        if (!input || typeof input !== 'object' || Array.isArray(input)
            || !isDate(input.date) || typeof input.litres !== 'number'
            || !Number.isFinite(input.litres) || input.litres < 0 || input.litres > 10_000_000) {
          return sendJson(response, 400, { error: 'date and a non-negative litres value are required' });
        }
        const state = await store.read();
        if (!state.farms.some((farm) => farm.id === input.farmId)) {
          return sendJson(response, 404, { error: 'Farm not found' });
        }
        const log = { id: randomUUID(), farmId: input.farmId, date: input.date, litres: input.litres };
        await store.transact((current) => {
          if (current.waterLogs.some((entry) => entry.farmId === log.farmId && entry.date === log.date)) {
            throw Object.assign(new Error('A water reading already exists for this farm and date'), { statusCode: 409 });
          }
          current.waterLogs.push(log);
        });
        return sendJson(response, 201, log);
      }

      if (request.method === 'GET' && url.pathname === '/impact/weekly') {
        const startDate = url.searchParams.get('startDate');
        if (!isDate(startDate) || new Date(`${startDate}T00:00:00Z`).getUTCDay() !== 1) {
          return sendJson(response, 400, { error: 'startDate must be a Monday in YYYY-MM-DD format' });
        }
        const endDate = new Date(Date.parse(`${startDate}T00:00:00Z`) + 6 * 86_400_000)
          .toISOString().slice(0, 10);
        const state = await store.read();
        const farms = state.farms.map((farm) => {
          const logs = state.waterLogs.filter((entry) => entry.farmId === farm.id
            && entry.date >= startDate && entry.date <= endDate);
          const baselineLitres = farm.baselineDailyLitres * logs.length;
          const actualLitres = logs.reduce((total, entry) => total + entry.litres, 0);
          return {
            farmId: farm.id,
            farmName: farm.name,
            recordedDays: logs.length,
            baselineLitres,
            actualLitres,
            savedLitres: baselineLitres - actualLitres,
          };
        });
        const collectedPickups = state.pickups.filter((pickup) => pickup.collectedKg !== undefined
          && pickup.collectionDate >= startDate && pickup.collectionDate <= endDate);
        return sendJson(response, 200, {
          startDate,
          endDate,
          farms,
          totalSavedLitres: farms.reduce((total, farm) => total + farm.savedLitres, 0),
          totalFrondsCollectedKg: collectedPickups.reduce((total, pickup) => total + pickup.collectedKg, 0),
        });
      }

      if (request.method === 'POST' && url.pathname === '/daily/run') {
        const state = await store.read();
        const results = [];
        for (const farm of state.farms) {
          try {
            const advice = createAdvice(farm, await weatherProvider(farm));
            const sentDates = (await store.read()).sentDates;
            if (sentDates[farm.id] === advice.date) {
              results.push({ farmId: farm.id, status: 'already-sent' });
              continue;
            }
            await messageSender({ to: farm.phone, text: advice.message });
            await store.transact((current) => { current.sentDates[farm.id] = advice.date; });
            results.push({ farmId: farm.id, status: 'sent', date: advice.date });
          } catch {
            results.push({ farmId: farm.id, status: 'failed' });
          }
        }
        return sendJson(response, 200, { results });
      }

      return sendJson(response, 404, { error: 'Not found' });
    } catch (error) {
      return sendJson(response, error.statusCode || 502, {
        error: error.statusCode ? error.message : 'The request could not be completed',
      });
    }
  });
}

function startDailyScheduler(server, token) {
  const configuredHour = Number(process.env.DAILY_SEND_HOUR_UTC ?? 5);
  if (!Number.isInteger(configuredHour) || configuredHour < 0 || configuredHour > 23) {
    throw new Error('DAILY_SEND_HOUR_UTC must be an integer from 0 to 23');
  }
  let lastRunKey;
  const timer = setInterval(() => {
    const now = new Date();
    const runKey = `${now.toISOString().slice(0, 10)}-${configuredHour}`;
    if (now.getUTCHours() === configuredHour && now.getUTCMinutes() < 2 && lastRunKey !== runKey) {
      lastRunKey = runKey;
      const request = http.request({
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/daily/run',
        method: 'POST',
        headers: { authorization: 'Bearer ' + token },
      });
      request.on('error', () => {});
      request.end();
    }
  }, 30_000);
  timer.unref();
  return timer;
}

async function processWhatsAppMessage(message, store, messageSender) {
  if (typeof message.id !== 'string' || typeof message.from !== 'string') return;
  const recipient = message.from.startsWith('+') ? message.from : `+${message.from}`;
  let reply;
  await store.transact((state) => {
    if (state.webhookMessages.includes(message.id)) return;
    state.webhookMessages.push(message.id);
    const farm = state.farms.find((entry) => entry.phone.replace(/\D/g, '') === message.from.replace(/\D/g, ''));
    if (!farm) {
      reply = 'Your farm is not registered yet. Please ask the project team to set it up.';
      return;
    }

    const body = message.type === 'text' ? message.text?.body?.trim() || '' : '';
    const ecMatch = body.match(/^EC\s+(\d+(?:\.\d+)?)$/i);
    if (ecMatch) {
      const wellEc = Number(ecMatch[1]);
      if (wellEc >= farm.roEc && Number.isFinite(wellEc)) {
        farm.wellEc = wellEc;
        reply = `Well-water EC updated to ${wellEc}. Your next irrigation advice will use this reading.`;
      } else {
        reply = `EC must be at least your configured RO-water EC (${farm.roEc}).`;
      }
      return;
    }

    const pickupMatch = body.match(/^PICKUP\s+(\d{4}-\d{2}-\d{2})\s+(\d+(?:\.\d+)?)$/i);
    if (pickupMatch) {
      const pickupDate = pickupMatch[1];
      const kilograms = Number(pickupMatch[2]);
      if (isDate(pickupDate) && kilograms > 0 && kilograms <= 100_000) {
        state.pickups.push({
          id: randomUUID(),
          farmId: farm.id,
          pickupDate,
          kilograms,
        });
        reply = `Pickup request booked for ${pickupDate}: ${kilograms} kg of palm fronds.`;
        return;
      }
    }
    reply = 'Send EC <your well EC reading> or PICKUP <YYYY-MM-DD> <kilograms>.';
  });

  if (reply) {
    try {
      await messageSender({ to: recipient, text: reply });
    } catch {
      return;
    }
  }
}

if (require.main === module) {
  if (!process.env.API_TOKEN) throw new Error('Set API_TOKEN before starting the service');
  const server = createServer();
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3000);
  server.listen(port, host, () => {
    startDailyScheduler(server, process.env.API_TOKEN);
    console.log(`Liwa Farm Assistant listening on http://${host}:${port}`);
  });
}

module.exports = { createServer, createAdvice, validateFarm, validSignature };
