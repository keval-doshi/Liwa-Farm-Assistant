'use strict';

async function getDailyWeather({ latitude, longitude, fetchImpl = fetch }) {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.search = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    daily: 'et0_fao_evapotranspiration,precipitation_sum',
    timezone: 'auto',
    forecast_days: '1',
  }).toString();

  const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error('Weather service is unavailable');
  const forecast = await response.json();
  const date = forecast.daily?.time?.[0];
  const et0Mm = forecast.daily?.et0_fao_evapotranspiration?.[0];
  const precipitationMm = forecast.daily?.precipitation_sum?.[0];
  if (typeof date !== 'string' || !Number.isFinite(et0Mm) || et0Mm < 0
      || !Number.isFinite(precipitationMm) || precipitationMm < 0) {
    throw new Error('Weather service returned incomplete daily data');
  }
  return { date, et0Mm, precipitationMm };
}

module.exports = { getDailyWeather };
