// Commands: what a Gladys action sends to ViCare.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHandlers } from '../src/app.js';
import { THERMOSTAT_MODE, WATER_HEATER_MODE } from '../src/modes.js';
import { createFakeGladys } from './helpers/fakeGladys.js';
import {
  BOILER_GATEWAY,
  HEATPUMP_GATEWAY,
  createFakeViCare,
  fixture,
  holdFirstDiscovery,
  linkedConfig,
} from './helpers/fakeViCare.js';

const CIRCUIT_MODE = 'heating.circuits.0.operating.modes.active';

/** Give the heat pump the modes of a Vitocal 111-S, 200 or 222-S. */
function combinedModeOnly({ gateways }) {
  const mode = gateways[HEATPUMP_GATEWAY].data.find((f) => f.feature === CIRCUIT_MODE);
  mode.properties.value.value = 'dhwAndHeatingCooling';
  mode.commands.setMode.params.mode.constraints.enum = ['dhw', 'dhwAndHeatingCooling', 'standby'];
}

async function setup(t, { prepare = () => {}, override } = {}) {
  const vicare = createFakeViCare({ override });
  prepare(vicare);
  const gladys = createFakeGladys({ config: linkedConfig() });
  const app = registerHandlers(gladys, { fetch: vicare.fetch });
  t.after(() => app.stop());
  await gladys.connect();
  const setValue = (type, platformId, key, value) => {
    const ids = gladys.externalIds(type, platformId);
    return gladys.handlers.setValue(
      { external_id: ids.device },
      { external_id: ids.feature(key) },
      value,
    );
  };
  return { vicare, gladys, setValue };
}

test('the setpoint is written to the active program, rounded to its stepping', async (t) => {
  const { vicare, gladys, setValue } = await setup(t);
  await setValue('heating-circuit', `${HEATPUMP_GATEWAY}-0-0`, 'target-temperature', 21.4);
  assert.deepEqual(vicare.commands(), [
    {
      feature: 'heating.circuits.0.operating.programs.normalHeating',
      command: 'setTemperature',
      deviceId: '0',
      params: { targetTemperature: 21 },
    },
  ]);
  const feature = gladys
    .externalIds('heating-circuit', `${HEATPUMP_GATEWAY}-0-0`)
    .feature('target-temperature');
  assert.equal(gladys.lastState(feature), 21);
});

test('the setpoint is clamped to the program limits', async (t) => {
  const { vicare, setValue } = await setup(t);
  await setValue('heating-circuit', `${HEATPUMP_GATEWAY}-0-0`, 'target-temperature', 45);
  assert.equal(vicare.commands()[0].params.targetTemperature, 37);
});

test('a program without adjustable temperature refuses the setpoint', async (t) => {
  const { vicare, setValue } = await setup(t);
  // The boiler circuit runs "standby".
  await assert.rejects(
    setValue('heating-circuit', `${BOILER_GATEWAY}-0-0`, 'target-temperature', 20),
    /active program "standby" has no adjustable temperature/,
  );
  assert.deepEqual(vicare.commands(), []);
});

test('the thermostat mode picks a ViCare mode the circuit accepts', async (t) => {
  const { vicare, setValue } = await setup(t);
  await setValue('heating-circuit', `${BOILER_GATEWAY}-0-0`, 'mode', THERMOSTAT_MODE.HEATING);
  await setValue('heating-circuit', `${BOILER_GATEWAY}-0-0`, 'mode', THERMOSTAT_MODE.OFF);
  await setValue('heating-circuit', `${HEATPUMP_GATEWAY}-0-0`, 'mode', THERMOSTAT_MODE.OFF);
  assert.deepEqual(
    vicare.commands().map((c) => c.params.mode),
    // Boiler: keeps hot water when off. Heat pump: no "dhw" mode, so standby.
    ['dhwAndHeating', 'dhw', 'standby'],
  );
});

test('an unsupported thermostat mode is refused without calling ViCare', async (t) => {
  const { vicare, setValue } = await setup(t);
  await assert.rejects(
    setValue('heating-circuit', `${HEATPUMP_GATEWAY}-0-0`, 'mode', THERMOSTAT_MODE.COOLING),
    /not supported by this circuit \(ViCare modes: heating, standby\)/,
  );
  assert.deepEqual(vicare.commands(), []);
});

test('Gladys starts again a heat pump that only has a combined heating mode', async (t) => {
  const { vicare, gladys, setValue } = await setup(t, { prepare: combinedModeOnly });
  const circuit = `${HEATPUMP_GATEWAY}-0-0`;
  const mode = gladys.externalIds('heating-circuit', circuit).feature('mode');
  await setValue('heating-circuit', circuit, 'mode', THERMOSTAT_MODE.OFF);
  assert.equal(gladys.lastState(mode), THERMOSTAT_MODE.OFF);
  await setValue('heating-circuit', circuit, 'mode', THERMOSTAT_MODE.HEATING);
  assert.deepEqual(
    vicare.commands().map((c) => c.params.mode),
    ['dhw', 'dhwAndHeatingCooling'],
  );
  // Read back as HEATING too: the Gladys thermostat writes its mode again every
  // minute while the circuit reports another one.
  await gladys.handlers.scanRequest();
  assert.equal(gladys.lastState(mode), THERMOSTAT_MODE.HEATING);
});

test('the value applied is confirmed to Gladys even when it did not change', async (t) => {
  const { gladys, setValue } = await setup(t, { prepare: combinedModeOnly });
  const circuit = `${HEATPUMP_GATEWAY}-0-0`;
  const ids = gladys.externalIds('heating-circuit', circuit);
  const sent = gladys.states.length;
  // Already heating, at 20 °C: the dashboard shows what the user asked for
  // until the integration answers.
  await setValue('heating-circuit', circuit, 'mode', THERMOSTAT_MODE.AUTO);
  await setValue('heating-circuit', circuit, 'target-temperature', 20.4);
  assert.deepEqual(gladys.states.slice(sent), [
    { device_feature_external_id: ids.feature('mode'), state: THERMOSTAT_MODE.HEATING },
    { device_feature_external_id: ids.feature('target-temperature'), state: 20 },
  ]);
});

test('hot water setpoint, mode and one-time charge', async (t) => {
  const { vicare, setValue } = await setup(t);
  await setValue('dhw', `${HEATPUMP_GATEWAY}-0`, 'target-temperature', 48);
  await setValue('dhw', `${HEATPUMP_GATEWAY}-0`, 'mode', WATER_HEATER_MODE.OFF);
  await setValue('dhw', `${HEATPUMP_GATEWAY}-0`, 'boost', 1);
  await setValue('dhw', `${HEATPUMP_GATEWAY}-0`, 'boost', 0);
  assert.deepEqual(
    vicare.commands().map(({ feature, command, params }) => [feature, command, params]),
    [
      ['heating.dhw.temperature.main', 'setTargetTemperature', { temperature: 48 }],
      ['heating.dhw.operating.modes.active', 'setMode', { mode: 'off' }],
      ['heating.dhw.oneTimeCharge', 'activate', {}],
      ['heating.dhw.oneTimeCharge', 'deactivate', {}],
    ],
  );
});

test('an unsupported hot water mode is refused', async (t) => {
  const { setValue } = await setup(t);
  await assert.rejects(
    setValue('dhw', `${HEATPUMP_GATEWAY}-0`, 'mode', WATER_HEATER_MODE.AWAY),
    /not supported by this appliance/,
  );
});

test('read-only features have no command', async (t) => {
  const { setValue } = await setup(t);
  await assert.rejects(
    setValue('heat-generator', `${HEATPUMP_GATEWAY}-0`, 'outside-temperature', 3),
    /No command/,
  );
});

test('commands for an appliance behind an offline gateway cost no API call', async (t) => {
  const offline = fixture('errors/gateway-offline');
  const { vicare, setValue } = await setup(t, {
    override: ({ url }) =>
      url.pathname.includes(`/gateways/${BOILER_GATEWAY}/`)
        ? { status: 400, body: offline }
        : undefined,
  });
  const before = vicare.apiRequests().length;
  // The Gladys thermostat tries a refused command again every minute.
  for (let minute = 0; minute < 60; minute += 1) {
    await assert.rejects(
      setValue('heating-circuit', `${BOILER_GATEWAY}-0-0`, 'target-temperature', 20),
      /has not answered yet.*n'a pas encore répondu/,
    );
  }
  assert.equal(vicare.apiRequests().length, before);
});

test('a command received while the integration starts waits for the appliances', async (t) => {
  const discovery = holdFirstDiscovery();
  const vicare = createFakeViCare({ override: discovery.override });
  const gladys = createFakeGladys({ config: linkedConfig() });
  const app = registerHandlers(gladys, { fetch: vicare.fetch });
  t.after(() => app.stop());
  const connecting = gladys.connect();
  await discovery.reached;
  const ids = gladys.externalIds('dhw', `${HEATPUMP_GATEWAY}-0`);
  const command = gladys.handlers.setValue(
    { external_id: ids.device },
    { external_id: ids.feature('target-temperature') },
    48,
  );
  discovery.release();
  await Promise.all([connecting, command]);
  assert.equal(vicare.commands().length, 1);
  // One discovery served both: the installations, then one call per gateway.
  assert.equal(vicare.apiRequests().length, 3 + 1);
});

test('a command waits for the start that replaced the one in progress', async (t) => {
  const discovery = holdFirstDiscovery();
  const replacement = holdFirstDiscovery();
  let discoveries = 0;
  const vicare = createFakeViCare({
    override: (request) => {
      if (request.url.pathname.endsWith('/equipment/installations')) {
        discoveries += 1;
      }
      return (discoveries < 2 ? discovery : replacement).override(request);
    },
  });
  const gladys = createFakeGladys({ config: linkedConfig() });
  const app = registerHandlers(gladys, { fetch: vicare.fetch });
  t.after(() => app.stop());
  const connecting = gladys.connect();
  await discovery.reached;
  const ids = gladys.externalIds('dhw', `${HEATPUMP_GATEWAY}-0`);
  const command = gladys.handlers.setValue(
    { external_id: ids.device },
    { external_id: ids.feature('target-temperature') },
    48,
  );
  // Judged below: an early refusal must not be an unhandled rejection.
  command.catch(() => {});
  const scanning = gladys.handlers.scanRequest();
  await replacement.reached;
  discovery.release();
  await connecting;
  replacement.release();
  await Promise.all([scanning, command]);
  assert.equal(vicare.commands().length, 1);
});

test('a refused command is reported to Gladys and nothing is published', async (t) => {
  const vicare = createFakeViCare({
    override: ({ method }) =>
      method === 'POST'
        ? { status: 400, body: { statusCode: 400, message: 'Invalid value' } }
        : undefined,
  });
  const gladys = createFakeGladys({ config: linkedConfig() });
  const app = registerHandlers(gladys, { fetch: vicare.fetch });
  t.after(() => app.stop());
  await gladys.connect();
  const ids = gladys.externalIds('dhw', `${HEATPUMP_GATEWAY}-0`);
  const published = gladys.states.length;
  await assert.rejects(
    gladys.handlers.setValue(
      { external_id: ids.device },
      { external_id: ids.feature('target-temperature') },
      50,
    ),
    /Invalid value/,
  );
  assert.equal(gladys.states.length, published);
});
