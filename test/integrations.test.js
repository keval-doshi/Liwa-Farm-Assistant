'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getDailyWeather } = require('../src/weather');
const { sendWhatsAppMessage } = require('../src/whatsapp');

test('requests daily ET0 and precipitation from the free Open-Meteo forecast', async () => {
  let requestedUrl;
  const weather = await getDailyWeather({
    latitude: 23.65,
    longitude: 53.72,
    fetchImpl: async (url) => {
      requestedUrl = url;
      return {
        ok: true,
        json: async () => ({
          daily: {
            time: ['2026-12-11'],
            et0_fao_evapotranspiration: [7.2],
            precipitation_sum: [0.4],
          },
        }),
      };
    },
  });

  assert.equal(weather.et0Mm, 7.2);
  assert.equal(weather.precipitationMm, 0.4);
  assert.equal(new URL(requestedUrl).searchParams.get('daily'), 'et0_fao_evapotranspiration,precipitation_sum');
});

test('sends WhatsApp text using the configured Cloud API credentials', async () => {
  let requestUrl;
  let requestOptions;
  await sendWhatsAppMessage({
    to: '+971501234567',
    text: 'Today: 1000 L',
    token: 'test-token',
    phoneNumberId: '123456789',
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return { ok: true };
    },
  });

  assert.equal(requestUrl, 'https://graph.facebook.com/v22.0/123456789/messages');
  assert.equal(requestOptions.headers.authorization, 'Bearer' + ' test-token');
  assert.equal(JSON.parse(requestOptions.body).text.body, 'Today: 1000 L');
});

test('uses the configured approved template for proactive WhatsApp messages', async () => {
  let requestOptions;
  await sendWhatsAppMessage({
    to: '+971501234567',
    text: 'Today: 1000 L',
    token: 'test-token',
    phoneNumberId: '123456789',
    templateName: 'daily_farm_advice',
    templateLanguage: 'en_US',
    fetchImpl: async (url, options) => {
      requestOptions = options;
      return { ok: true };
    },
  });

  const payload = JSON.parse(requestOptions.body);
  assert.equal(payload.type, 'template');
  assert.equal(payload.template.name, 'daily_farm_advice');
  assert.equal(payload.template.components[0].parameters[0].text, 'Today: 1000 L');
});

test('rejects invalid WhatsApp recipients and failed provider responses', async () => {
  await assert.rejects(sendWhatsAppMessage({
    to: 'not-a-phone',
    text: 'hello',
    token: 'test-token',
    phoneNumberId: '123456789',
  }), /international phone number/);
  await assert.rejects(sendWhatsAppMessage({
    to: '+971501234567',
    text: 'hello',
    token: 'test-token',
    phoneNumberId: '123456789',
    fetchImpl: async () => ({ ok: false }),
  }), /could not be delivered/);
});
