'use strict';

const http = require('node:http');
const { timingSafeEqual, randomUUID } = require('node:crypto');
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
  const supplied = request.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token || !supplied) return false;
  const expectedBuffer = Buffer.from(token);
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length === suppliedBuffer.length
    && timingSafeEqual(expectedBuffer, suppliedBuffer);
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
    'wellEc', 'roEc', 'targetEc',
  ];
  for (const field of fields) {
    if (typeof input[field] !== 'number' || !Number.isFinite(input[field])) {
      throw Object.assign(new Error(`${field} must be a finite number`), { statusCode: 400 });
    }
  }
  if (input.latitude < -90 || input.latitude > 90 || input.longitude < -180 || input.longitude > 180) {
    throw Object.assign(new Error('latitude or longitude is out of range'), { statusCode: 400 });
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
  store = new JsonStore(process.env.DATA_FILE || './data/state.json'),
  weatherProvider = getDailyWeather,
  messageSender = sendWhatsAppMessage,
} = {}) {
  return http.createServer(async (request, response) => {
    try {
      if (!authorized(request, token)) {
        return sendJson(response, token ? 401 : 503, { error: token ? 'Unauthorized' : 'API_TOKEN is not configured' });
      }

      const url = new URL(request.url, 'http://localhost');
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

      if (request.method === 'GET' && url.pathname === '/pickups/routes') {
        const state = await store.read();
        const routes = groupPickups(state.pickups, state.farms);
        const date = url.searchParams.get('date');
        if (date && !isDate(date)) return sendJson(response, 400, { error: 'date must use YYYY-MM-DD format' });
        return sendJson(response, 200, date ? routes.filter((route) => route.pickupDate === date) : routes);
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

module.exports = { createServer, createAdvice, validateFarm };
