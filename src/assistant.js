'use strict';

const EARTH_RADIUS_KM = 6371;

function assertFinite(name, value, { min = 0, exclusive = false } = {}) {
  if (!Number.isFinite(value) || (exclusive ? value <= min : value < min)) {
    throw new TypeError(`${name} must be a finite number ${exclusive ? 'greater than' : 'at least'} ${min}`);
  }
}

function calculateIrrigation({
  areaHa,
  et0Mm,
  cropCoefficient,
  effectiveRainMm = 0,
  irrigationEfficiency = 0.85,
}) {
  assertFinite('areaHa', areaHa, { exclusive: true });
  assertFinite('et0Mm', et0Mm);
  assertFinite('cropCoefficient', cropCoefficient, { exclusive: true });
  assertFinite('effectiveRainMm', effectiveRainMm);
  if (!Number.isFinite(irrigationEfficiency) || irrigationEfficiency <= 0 || irrigationEfficiency > 1) {
    throw new TypeError('irrigationEfficiency must be greater than 0 and at most 1');
  }

  const netWaterMm = Math.max(0, et0Mm * cropCoefficient - effectiveRainMm);
  const litresPerDay = netWaterMm * areaHa * 10_000 / irrigationEfficiency;
  return {
    netWaterMm,
    litresPerDay: Math.round(litresPerDay),
  };
}

function calculateBlend({ litresPerDay, wellEc, roEc, targetEc }) {
  assertFinite('litresPerDay', litresPerDay);
  assertFinite('wellEc', wellEc);
  assertFinite('roEc', roEc);
  assertFinite('targetEc', targetEc);
  if (wellEc < roEc) {
    throw new TypeError('wellEc must be at least roEc');
  }
  if (targetEc < roEc) {
    throw new RangeError('targetEc cannot be lower than roEc');
  }

  let wellFraction = 1;
  if (wellEc > targetEc) {
    if (wellEc === roEc) {
      throw new RangeError('The configured water sources cannot reach targetEc');
    }
    wellFraction = (targetEc - roEc) / (wellEc - roEc);
  }
  wellFraction = Math.max(0, Math.min(1, wellFraction));

  const wellLitres = Math.round(litresPerDay * wellFraction);
  return {
    wellLitres,
    roLitres: Math.max(0, litresPerDay - wellLitres),
    wellFraction,
    roFraction: 1 - wellFraction,
  };
}

function formatAdvice({ date, irrigation, blend }) {
  return [
    `Liwa Farm Assistant · ${date}`,
    `Irrigate ${irrigation.litresPerDay.toLocaleString('en-US')} L today.`,
    `Blend ${blend.wellLitres.toLocaleString('en-US')} L well water + ${blend.roLitres.toLocaleString('en-US')} L RO water.`,
    'Check your EC reading and local agronomist-approved settings before irrigation.',
  ].join('\n');
}

function distanceKm(first, second) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const lat1 = radians(first.latitude);
  const lat2 = radians(second.latitude);
  const deltaLat = lat2 - lat1;
  const deltaLon = radians(second.longitude - first.longitude);
  const a = Math.sin(deltaLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

function groupPickups(pickups, farms, maxDistanceKm = 20) {
  assertFinite('maxDistanceKm', maxDistanceKm, { exclusive: true });
  const farmsById = new Map(farms.map((farm) => [farm.id, farm]));
  const byDate = new Map();
  for (const pickup of pickups) {
    if (pickup.collectedKg !== undefined && pickup.collectedKg >= pickup.kilograms) continue;
    if (!byDate.has(pickup.pickupDate)) byDate.set(pickup.pickupDate, []);
    byDate.get(pickup.pickupDate).push(pickup);
  }

  const routes = [];
  for (const [pickupDate, datedPickups] of byDate) {
    const dateRoutes = [];
    for (const pickup of datedPickups) {
      const farm = farmsById.get(pickup.farmId);
      if (!farm) continue;
      let route = dateRoutes.find((candidate) => (
        distanceKm(farmsById.get(candidate.pickups[0].farmId), farm) <= maxDistanceKm
      ));
      if (!route) {
        route = { pickupDate, pickups: [], totalKg: 0 };
        dateRoutes.push(route);
      }
      const remainingPickup = {
        ...pickup,
        kilograms: Math.max(0, pickup.kilograms - (pickup.collectedKg || 0)),
        farmName: farm.name,
      };
      route.pickups.push(remainingPickup);
      route.totalKg += remainingPickup.kilograms;
    }
    routes.push(...dateRoutes.map((route) => ({
      ...route,
      totalKg: Math.round(route.totalKg * 100) / 100,
    })));
  }
  return routes;
}

module.exports = {
  calculateBlend,
  calculateIrrigation,
  formatAdvice,
  groupPickups,
};
