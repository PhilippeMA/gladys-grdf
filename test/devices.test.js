import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEVICE_TYPE,
  FEATURE,
  buildDevice,
  buildDeviceName,
  buildEnergyIntervals,
  buildStates,
  estimatedFlag,
  lastPublishedValues,
} from '../src/devices/gasMeter.js';
import { buildDiscoveredDevices, filterPces, findPceByExternalId } from '../src/devices/index.js';
import { createFakeGladys } from './helpers/fakeGladys.js';

const PCE = '01234567890123';

test('the device declares no poll_frequency: the core only accepts LAN-speed values', () => {
  // DEVICE_POLL_FREQUENCIES, in milliseconds, tops out at one minute — the
  // integration schedules its own refresh instead. Publishing a value outside
  // that list is rejected with "invalid poll frequency".
  const device = buildDevice(createFakeGladys(), { pce: PCE });
  assert.equal(device.poll_frequency, undefined);
});

test('a meter becomes one device carrying six read-only sensors', () => {
  const gladys = createFakeGladys();
  const device = buildDevice(gladys, { pce: PCE, alias: 'Maison' });

  assert.equal(device.external_id, `${DEVICE_TYPE}:${PCE}`);
  assert.deepEqual(
    device.features.map((feature) => feature.external_id),
    [
      `${DEVICE_TYPE}:${PCE}:${FEATURE.DAILY_ENERGY}`,
      `${DEVICE_TYPE}:${PCE}:${FEATURE.DAILY_VOLUME}`,
      `${DEVICE_TYPE}:${PCE}:${FEATURE.INDEX}`,
      `${DEVICE_TYPE}:${PCE}:${FEATURE.TEMPERATURE}`,
      `${DEVICE_TYPE}:${PCE}:${FEATURE.CONVERSION_FACTOR}`,
      `${DEVICE_TYPE}:${PCE}:${FEATURE.ESTIMATED}`,
    ],
  );
  for (const feature of device.features) {
    assert.equal(feature.read_only, true, `${feature.name} must stay read-only`);
    assert.equal(feature.keep_history, true, `${feature.name} must keep its history`);
    assert.ok(feature.category, `${feature.name} needs a category`);
    assert.ok(feature.type, `${feature.name} needs a type`);
  }
  // Gladys has no kWh/m³ unit, and a binary has none: those two say it in
  // their name. Every measurement with a real unit must declare it.
  const unitless = [FEATURE.CONVERSION_FACTOR, FEATURE.ESTIMATED].map(
    (key) => `${DEVICE_TYPE}:${PCE}:${key}`,
  );
  for (const feature of device.features.filter((f) => !unitless.includes(f.external_id))) {
    assert.ok(feature.unit, `${feature.name} needs a unit`);
  }
});

test('the extra GRDF fields stay out of the energy pipeline', () => {
  // An energy-sensor feature is picked up by the Gladys energy monitoring;
  // a kWh/m³ factor or a yes/no flag must not be.
  const device = buildDevice(createFakeGladys(), { pce: PCE });
  const byKey = (key) => device.features.find((f) => f.external_id.endsWith(`:${key}`));
  assert.equal(byKey(FEATURE.CONVERSION_FACTOR).category, 'unknown');
  // The pairs the Gladys front knows (icon + type label): `unknown`/`decimal`
  // is accepted by the API but rendered as a blank grey square.
  assert.equal(byKey(FEATURE.CONVERSION_FACTOR).type, 'unknown');
  assert.equal(byKey(FEATURE.ESTIMATED).category, 'unknown');
  assert.equal(byKey(FEATURE.ESTIMATED).type, 'binary');
});

test('estimatedFlag reads the GRDF qualification as a binary', () => {
  assert.equal(estimatedFlag('Estimé'), 1);
  assert.equal(estimatedFlag('Estime'), 1);
  assert.equal(estimatedFlag('Mesuré'), 0);
  assert.equal(estimatedFlag('Corrigé'), 0);
  // No qualification is no information: never guessed as "measured".
  assert.equal(estimatedFlag(undefined), undefined);
  assert.equal(estimatedFlag(''), undefined);
});

test('buildStates publishes the on-change features only when they move, and on the newest day', () => {
  const gladys = createFakeGladys();
  const previous = {};
  const day = (d, conversionFactor, quality) => ({ day: d, conversionFactor, quality });
  const states = buildStates(
    gladys,
    PCE,
    [
      day('2026-08-01', 11.1, 'Mesuré'),
      day('2026-08-02', 11.1, 'Mesuré'),
      day('2026-08-03', 11.3, 'Estimé'),
      day('2026-08-04', 11.3, 'Estimé'),
    ],
    { previous },
  );
  assert.deepEqual(
    states.map((s) => [
      s.device_feature_external_id.split(':').pop(),
      s.state,
      s.created_at.toISOString().slice(0, 10),
    ]),
    [
      [FEATURE.CONVERSION_FACTOR, 11.1, '2026-08-01'],
      [FEATURE.ESTIMATED, 0, '2026-08-01'],
      [FEATURE.CONVERSION_FACTOR, 11.3, '2026-08-03'],
      [FEATURE.ESTIMATED, 1, '2026-08-03'],
      [FEATURE.CONVERSION_FACTOR, 11.3, '2026-08-04'],
      [FEATURE.ESTIMATED, 1, '2026-08-04'],
    ],
  );
  // The tracker is carried to the next batch of the same import.
  assert.deepEqual(previous, { [FEATURE.CONVERSION_FACTOR]: 11.3, [FEATURE.ESTIMATED]: 1 });
});

test('lastPublishedValues reads what Gladys holds, and ignores the rest', () => {
  const gladys = createFakeGladys();
  const device = {
    features: [
      { external_id: `${DEVICE_TYPE}:${PCE}:${FEATURE.CONVERSION_FACTOR}`, last_value: 11.2 },
      { external_id: `${DEVICE_TYPE}:${PCE}:${FEATURE.ESTIMATED}`, last_value: null },
      { external_id: `${DEVICE_TYPE}:${PCE}:${FEATURE.INDEX}`, last_value: 12004 },
    ],
  };
  assert.deepEqual(lastPublishedValues(gladys, PCE, device), {
    [FEATURE.CONVERSION_FACTOR]: 11.2,
    [FEATURE.ESTIMATED]: undefined,
  });
  // A device updated before this version has neither feature yet.
  assert.deepEqual(lastPublishedValues(gladys, PCE, { features: [] }), {
    [FEATURE.CONVERSION_FACTOR]: undefined,
    [FEATURE.ESTIMATED]: undefined,
  });
});

test('the device name uses the alias set in Mon Espace, or the PCE number', () => {
  assert.equal(buildDeviceName({ pce: PCE, alias: 'Maison' }), 'Gazpar Maison');
  assert.equal(buildDeviceName({ pce: PCE, alias: '   ' }), `Gazpar ${PCE}`);
  assert.equal(buildDeviceName({ pce: PCE }), `Gazpar ${PCE}`);
});

test('one device is discovered per metering point', () => {
  const gladys = createFakeGladys();
  const devices = buildDiscoveredDevices(gladys, [{ pce: PCE }, { pce: '98765432109876' }]);
  assert.deepEqual(
    devices.map((device) => device.external_id),
    [`${DEVICE_TYPE}:${PCE}`, `${DEVICE_TYPE}:98765432109876`],
  );
});

test('filterPces keeps everything when the user configured no filter', () => {
  const entries = [{ pce: PCE }, { pce: '98765432109876' }];
  assert.deepEqual(filterPces(entries, ''), entries);
  assert.deepEqual(filterPces(entries, '   '), entries);
});

test('filterPces keeps only the metering points the user listed', () => {
  const entries = [{ pce: PCE }, { pce: '98765432109876' }];
  assert.deepEqual(filterPces(entries, '98765432109876'), [{ pce: '98765432109876' }]);
  assert.deepEqual(filterPces(entries, `${PCE}, 98765432109876`), entries);
  assert.deepEqual(filterPces(entries, '00000000000000'), []);
});

test('a Gladys device is routed back to its metering point', () => {
  const gladys = createFakeGladys();
  const entries = [{ pce: PCE }, { pce: '98765432109876' }];
  assert.deepEqual(findPceByExternalId(gladys, entries, `${DEVICE_TYPE}:98765432109876`), {
    pce: '98765432109876',
  });
  assert.equal(findPceByExternalId(gladys, entries, `${DEVICE_TYPE}:unknown`), undefined);
});

test('buildStates timestamps every value on its own gas day', () => {
  const gladys = createFakeGladys();
  const states = buildStates(gladys, PCE, [
    { day: '2026-08-01', energy: 44.5, volume: 4, endIndex: 12004, temperature: 18.4 },
  ]);

  // Three states, not four: the energy is the meter's consumption and goes
  // through the dated-consumption API instead, so Gladys can price it.
  assert.equal(states.length, 3);
  for (const state of states) {
    assert.equal(state.created_at.toISOString(), '2026-08-01T12:00:00.000Z');
  }
  assert.deepEqual(
    states.map((state) => [state.device_feature_external_id, state.state]),
    [
      [`${DEVICE_TYPE}:${PCE}:${FEATURE.DAILY_VOLUME}`, 4],
      [`${DEVICE_TYPE}:${PCE}:${FEATURE.INDEX}`, 12004],
      [`${DEVICE_TYPE}:${PCE}:${FEATURE.TEMPERATURE}`, 18.4],
    ],
  );
});

test('the daily energy becomes an interval dated by its gas day', () => {
  const intervals = buildEnergyIntervals([
    { day: '2026-08-01', energy: 44.5 },
    { day: '2026-08-02', energy: 0 },
  ]);

  // The date, not an instant: Gladys resolves it to the local midnight of its
  // own timezone and owns the interval from there.
  assert.deepEqual(intervals, [
    { date: '2026-08-01', kwh: 44.5 },
    { date: '2026-08-02', kwh: 0 },
  ]);
});

test('a day GRDF has no energy for produces no interval', () => {
  assert.deepEqual(buildEnergyIntervals([{ day: '2026-08-01', volume: 4 }]), []);
  assert.deepEqual(buildEnergyIntervals([{ day: '2026-08-01', energy: undefined }]), []);
});

test('buildStates never turns a missing measurement into a zero', () => {
  const gladys = createFakeGladys();
  const states = buildStates(gladys, PCE, [
    {
      day: '2026-08-01',
      energy: 44.5,
      volume: undefined,
      endIndex: undefined,
      temperature: undefined,
    },
  ]);
  assert.deepEqual(states, [], 'nothing but the energy was known that day');
});

test('buildStates keeps a genuine zero (a day without gas is data too)', () => {
  const gladys = createFakeGladys();
  const states = buildStates(gladys, PCE, [{ day: '2026-08-01', energy: 0, volume: 0 }]);
  assert.deepEqual(
    states.map((state) => state.state),
    [0],
  );
});
