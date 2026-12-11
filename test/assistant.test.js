'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  calculateBlend,
  calculateIrrigation,
  formatAdvice,
  groupPickups,
} = require('../src/assistant');

test('calculates daily irrigation from ET0, rainfall, farm area, and efficiency', () => {
  assert.deepEqual(calculateIrrigation({
    areaHa: 1,
    et0Mm: 8,
    cropCoefficient: 0.8,
    effectiveRainMm: 1,
    irrigationEfficiency: 0.8,
  }), { netWaterMm: 5.4, litresPerDay: 67500 });
});

test('does not recommend irrigation when effective rainfall covers crop demand', () => {
  assert.deepEqual(calculateIrrigation({
    areaHa: 0.5,
    et0Mm: 5,
    cropCoefficient: 0.8,
    effectiveRainMm: 4,
  }), { netWaterMm: 0, litresPerDay: 0 });
});

test('splits irrigation volume to meet the configured blended EC target', () => {
  assert.deepEqual(calculateBlend({
    litresPerDay: 1000,
    wellEc: 8,
    roEc: 0.5,
    targetEc: 2,
  }), {
    wellLitres: 200,
    roLitres: 800,
    wellFraction: 0.2,
    roFraction: 0.8,
  });
});

test('rejects invalid efficiencies and unattainable EC targets', () => {
  assert.throws(() => calculateIrrigation({
    areaHa: 1, et0Mm: 5, cropCoefficient: 0.8, irrigationEfficiency: 0,
  }), /irrigationEfficiency/);
  assert.throws(() => calculateBlend({
    litresPerDay: 1000, wellEc: 8, roEc: 1, targetEc: 0.5,
  }), /targetEc/);
});

test('formats concise daily WhatsApp guidance', () => {
  assert.match(formatAdvice({
    date: '2026-12-11',
    irrigation: { litresPerDay: 1200 },
    blend: { wellLitres: 300, roLitres: 900 },
  }), /Irrigate 1,200 L today\.\nBlend 300 L well water \+ 900 L RO water/);
});

test('groups nearby same-day farms while keeping separate dates and distant farms apart', () => {
  const farms = [
    { id: 'a', name: 'A', latitude: 23, longitude: 53 },
    { id: 'b', name: 'B', latitude: 23.05, longitude: 53 },
    { id: 'c', name: 'C', latitude: 24, longitude: 53 },
  ];
  const routes = groupPickups([
    { id: '1', farmId: 'a', pickupDate: '2026-12-12', kilograms: 20 },
    { id: '2', farmId: 'b', pickupDate: '2026-12-12', kilograms: 30 },
    { id: '3', farmId: 'c', pickupDate: '2026-12-12', kilograms: 40 },
    { id: '4', farmId: 'b', pickupDate: '2026-12-13', kilograms: 10 },
  ], farms);

  assert.equal(routes.length, 3);
  assert.equal(routes[0].totalKg, 50);
  assert.equal(routes[0].pickups.length, 2);
  assert.equal(routes[1].totalKg, 40);
  assert.equal(routes[2].pickupDate, '2026-12-13');
});
