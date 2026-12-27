// End to end: the SDK handlers of src/app.js, driven like Gladys would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHandlers } from '../src/app.js';
import { MESSAGES, WIDGET_MESSAGES } from '../src/messages.js';
import { createFakeGladys } from './helpers/fakeGladys.js';
import {
  BOILER_GATEWAY,
  HEATPUMP_GATEWAY,
  createFakeViCare,
  fixture,
  holdFirstDiscovery,
  linkedConfig,
} from './helpers/fakeViCare.js';

const REDIRECT_URI = 'https://my.gladysassistant.com/redirect/oauth';

function setup(t, { config = {}, override, now } = {}) {
  const vicare = createFakeViCare({ override });
  const gladys = createFakeGladys({ config });
  const app = registerHandlers(gladys, { fetch: vicare.fetch, now });
  t.after(() => app.stop());
  return { vicare, gladys, app };
}

test('without a client id, the status asks for it and nothing is called', async (t) => {
  const { vicare, gladys } = setup(t);
  await gladys.connect();
  assert.deepEqual(gladys.lastStatus(), { connected: false, message: MESSAGES.missingClientId });
  assert.equal(vicare.requests.length, 0);
});

test('with a client id but no account, the status asks to click Connect', async (t) => {
  const { gladys } = setup(t, { config: { client_id: 'client-123' } });
  await gladys.connect();
  assert.deepEqual(gladys.lastStatus(), { connected: false, message: MESSAGES.notLinked });
});

test('a linked account publishes the devices and their states on connection', async (t) => {
  const { vicare, gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });
  assert.equal(gladys.discoveredDevices.length, 6);
  assert.ok(gladys.states.length > 30);
  // 1 call for the installations + 1 per gateway.
  assert.equal(vicare.apiRequests().length, 3);
});

test('the Connect flow: authorize URL, callback, tokens stored, devices published', async (t) => {
  const { vicare, gladys } = setup(t, { config: { client_id: 'client-123' } });
  await gladys.connect();

  const authorizeUrl = new URL(
    await gladys.handlers.oauthAuthorizeUrl('vicare_account', REDIRECT_URI),
  );
  assert.equal(authorizeUrl.searchParams.get('client_id'), 'client-123');
  assert.equal(authorizeUrl.searchParams.get('redirect_uri'), REDIRECT_URI);
  const state = authorizeUrl.searchParams.get('state');
  assert.ok(state);

  await gladys.handlers.oauthCallback('vicare_account', {
    code: 'abc',
    state,
    redirectUri: REDIRECT_URI,
  });
  const tokenRequest = vicare.requests.find((r) => r.url.pathname === '/idp/v3/token');
  assert.equal(tokenRequest.body.code, 'abc');
  assert.equal(tokenRequest.body.client_id, 'client-123');
  assert.ok(tokenRequest.body.code_verifier.length >= 43);
  assert.equal(gladys.config.access_token, 'access-1');
  assert.equal(gladys.config.refresh_token, 'refresh-1');
  assert.ok(gladys.config.token_expires_at > Date.now());
  assert.equal(gladys.discoveredDevices.length, 6);
  assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });
});

test('the callback refuses a state it did not issue', async (t) => {
  const { vicare, gladys } = setup(t, { config: { client_id: 'client-123' } });
  await gladys.connect();
  await assert.rejects(
    gladys.handlers.oauthCallback('vicare_account', {
      code: 'abc',
      state: 'forged',
      redirectUri: REDIRECT_URI,
    }),
    /Unknown or expired authorization/,
  );
  assert.equal(vicare.requests.length, 0);
});

test('Connect without a saved client id explains what to do, in both languages', async (t) => {
  const { gladys } = setup(t);
  await gladys.connect();
  await assert.rejects(
    gladys.handlers.oauthAuthorizeUrl('vicare_account', REDIRECT_URI),
    /Save the configuration with the client ID first.*Enregistrez d'abord la configuration/,
  );
});

test('a revoked authorization asks to connect again', async (t) => {
  const { gladys } = setup(t, {
    config: linkedConfig({ token_expires_at: 0 }),
    override: ({ url }) =>
      url.pathname.endsWith('/token')
        ? { status: 400, body: { error: 'invalid_grant' } }
        : undefined,
  });
  await gladys.connect();
  assert.deepEqual(gladys.lastStatus(), { connected: false, message: MESSAGES.authExpired });
});

test('the quota error at start-up is explained with the resume time', async (t) => {
  const body = fixture('errors/rate-limit');
  const { gladys } = setup(t, { config: linkedConfig(), override: () => ({ status: 429, body }) });
  await gladys.connect();
  const { connected, message } = gladys.lastStatus();
  assert.equal(connected, false);
  assert.match(message.en, /quota reached: the integration resumes at 16:20 UTC/);
  assert.match(message.fr, /16:20 UTC/);
});

test('changing the client id forgets the tokens of the previous one', async (t) => {
  const { gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  await gladys.handlers.configUpdated({ ...gladys.config, client_id: 'another-client' });
  assert.equal(gladys.config.refresh_token, '');
  assert.equal(gladys.config.access_token, '');
  assert.deepEqual(gladys.lastStatus(), { connected: false, message: MESSAGES.notLinked });
});

test('the echo of our own token writes changes nothing', async (t) => {
  const { vicare, gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  const calls = vicare.requests.length;
  await gladys.handlers.configUpdated({ ...gladys.config, access_token: 'other' });
  assert.equal(vicare.requests.length, calls);
  assert.deepEqual(gladys.configWrites, []);
});

test('the test button summarizes the account', async (t) => {
  const { gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  const message = await gladys.handlers['action:test_connection']({});
  assert.match(
    message.en,
    /^Connected to ViCare: 1 installation\(s\), 2 gateway\(s\), 2 heating appliance\(s\)/,
  );
  assert.match(message.en, /VScotHO1_200_11, E3_Vitocal_250A/);
  assert.match(message.en, /6 device\(s\) available in the Discovery tab\.$/);
  assert.match(message.fr, /^Connecté à ViCare : 1 installation\(s\)/);
});

test('the test button explains a missing setup instead of failing', async (t) => {
  const { gladys } = setup(t, { config: { client_id: 'client-123' } });
  await gladys.connect();
  assert.deepEqual(await gladys.handlers['action:test_connection']({}), MESSAGES.notLinked);
});

test('the test button reports an API error', async (t) => {
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: () => ({ status: 500, body: { statusCode: 500, message: 'Internal server error' } }),
  });
  await gladys.connect();
  const message = await gladys.handlers['action:test_connection']({});
  assert.match(
    message.en,
    /^ViCare API error \(Internal server error\), retrying at the next refresh\.$/,
  );
});

test('a scan request publishes the devices again', async (t) => {
  const { gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  gladys.discoveredDevices = [];
  await gladys.handlers.scanRequest();
  assert.equal(gladys.discoveredDevices.length, 6);
});

test('creating a device in Gladys re-sends its states', async (t) => {
  const { gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  const dhw = gladys.externalIds('dhw', `${HEATPUMP_GATEWAY}-0`).device;
  const sent = gladys.states.length;
  await gladys.handlers.deviceCreated({ external_id: dhw });
  const resent = gladys.states.slice(sent);
  assert.ok(resent.length > 0);
  assert.ok(resent.every((s) => s.device_feature_external_id.startsWith(`${dhw}:`)));
});

test('a gateway in error at start-up does not hide the other one', async (t) => {
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      url.pathname.includes(`/gateways/${BOILER_GATEWAY}/`)
        ? { status: 500, body: { statusCode: 500, message: 'Internal server error' } }
        : undefined,
  });
  await gladys.connect();
  assert.equal(gladys.discoveredDevices.length, 3);
  assert.equal(gladys.lastStatus().connected, true);
});

test('a failed start is retried later, even after a failed test', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let down = true;
  const { vicare, gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      down && url.pathname.startsWith('/iot/')
        ? { status: 503, body: { statusCode: 503, message: 'Unavailable' } }
        : undefined,
  });
  await gladys.connect();
  assert.equal(gladys.lastStatus().connected, false);
  await gladys.handlers['action:test_connection']({});

  down = false;
  const calls = vicare.apiRequests().length;
  t.mock.timers.tick(5 * 60 * 1000);
  for (let i = 0; i < 50; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(vicare.apiRequests().length, calls + 3);
  assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });
  assert.equal(gladys.discoveredDevices.length, 6);
});

// Fire the timers up to `ms` later, and let the work they started complete.
async function advance(t, ms) {
  t.mock.timers.tick(ms);
  for (let i = 0; i < 80; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const featureCalls = (vicare) =>
  vicare.requests.filter((r) => r.url.pathname.endsWith('/features'));

test('a gateway offline at start-up is found when it comes back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let offline = true;
  const body = fixture('errors/gateway-offline');
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      offline && url.pathname.includes(`/gateways/${BOILER_GATEWAY}/`)
        ? { status: 400, body }
        : undefined,
  });
  await gladys.connect();
  assert.equal(gladys.discoveredDevices.length, 3);
  assert.equal(gladys.lastStatus().connected, true);
  assert.match(gladys.lastStatus().message.en, /^1 of 2 gateway\(s\) unreachable/);
  assert.match(gladys.lastStatus().message.fr, /^1 passerelle\(s\) sur 2 injoignable\(s\)/);

  offline = false;
  await advance(t, 2 * 120_000);
  assert.equal(gladys.discoveredDevices.length, 6);
  const dhw = gladys.externalIds('dhw', `${BOILER_GATEWAY}-0`);
  assert.equal(gladys.lastState(dhw.feature('target-temperature')), 55);
  assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });
});

test('a scan while a gateway is offline keeps its appliances', async (t) => {
  let offline = false;
  const body = fixture('errors/gateway-offline');
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      offline && url.pathname.includes(`/gateways/${BOILER_GATEWAY}/`)
        ? { status: 400, body }
        : undefined,
  });
  await gladys.connect();
  offline = true;
  await gladys.handlers.scanRequest();
  assert.equal(gladys.discoveredDevices.length, 6);
});

test('an appliance missing from the first answer of its gateway is found later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let booting = true;
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      booting && url.pathname.endsWith(`/gateways/${BOILER_GATEWAY}/features`)
        ? { status: 200, body: { data: [] } }
        : undefined,
  });
  await gladys.connect();
  assert.equal(gladys.discoveredDevices.length, 3);

  booting = false;
  await advance(t, 2 * 120_000);
  assert.equal(gladys.discoveredDevices.length, 6);
  const dhw = gladys.externalIds('dhw', `${BOILER_GATEWAY}-0`);
  assert.equal(gladys.lastState(dhw.feature('target-temperature')), 55);
});

test('an appliance first reported in part is completed later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const OUTSIDE = 'heating.sensors.temperature.outside';
  let reported = (feature) => feature.feature === OUTSIDE;
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      url.pathname.endsWith(`/gateways/${BOILER_GATEWAY}/features`)
        ? { status: 200, body: { data: fixture('gateway-boiler').data.filter(reported) } }
        : undefined,
  });
  await gladys.connect();
  const ids = gladys.externalIds('heat-generator', `${BOILER_GATEWAY}-0`);
  const keys = () =>
    gladys.discoveredDevices
      .find((d) => d.external_id === ids.device)
      .features.map((f) => f.external_id.split(':').pop());
  assert.deepEqual(keys(), ['outside-temperature']);

  // The complete answer, but without the value known so far: nothing is lost.
  reported = (feature) => feature.feature !== OUTSIDE;
  await advance(t, 2 * 120_000);
  assert.ok(keys().includes('outside-temperature'));
  assert.ok(keys().includes('burner-0-active'));
  assert.equal(new Set(keys()).size, keys().length);
  assert.equal(gladys.lastState(ids.feature('burner-0-active')), 0);
});

test('the old values of an offline gateway are never sent as fresh ones', async (t) => {
  let offline = false;
  const body = fixture('errors/gateway-offline');
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      offline && url.pathname.includes(`/gateways/${BOILER_GATEWAY}/`)
        ? { status: 400, body }
        : undefined,
  });
  await gladys.connect();
  offline = true;
  const sent = gladys.states.length;
  gladys.emit('disconnected');
  await gladys.connect();
  const resent = gladys.states.slice(sent);
  assert.ok(resent.length > 0);
  assert.ok(resent.every((s) => !s.device_feature_external_id.includes(BOILER_GATEWAY)));
});

test('the status is not "connected" when no gateway can be reached', async (t) => {
  const body = fixture('errors/gateway-offline');
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) => (url.pathname.endsWith('/features') ? { status: 400, body } : undefined),
  });
  await gladys.connect();
  assert.equal(gladys.lastStatus().connected, false);
  assert.match(gladys.lastStatus().message.en, /^2 of 2 gateway\(s\) unreachable/);
});

test('a reconnection during the discovery leaves a single refresh loop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const discovery = holdFirstDiscovery();
  const { vicare, gladys } = setup(t, {
    config: linkedConfig(),
    override: discovery.override,
  });
  const first = gladys.connect();
  await discovery.reached;
  gladys.emit('disconnected');
  await gladys.connect();
  discovery.release();
  await first;

  vicare.requests.length = 0;
  await advance(t, 2 * 120_000);
  // One call per gateway and per interval.
  assert.equal(featureCalls(vicare).length, 2);
});

test('a disconnection during the discovery starts no refresh loop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const discovery = holdFirstDiscovery();
  const { vicare, gladys } = setup(t, {
    config: linkedConfig(),
    override: discovery.override,
  });
  const connecting = gladys.connect();
  await discovery.reached;
  gladys.emit('disconnected');
  discovery.release();
  await connecting;

  vicare.requests.length = 0;
  await advance(t, 10 * 120_000);
  assert.equal(vicare.requests.length, 0);
});

const OFFLINE = { status: 400, body: fixture('errors/gateway-offline') };

for (const [name, read] of [
  ['a scan', (gladys) => gladys.handlers.scanRequest()],
  ['a connection test', (gladys) => gladys.handlers['action:test_connection']({})],
]) {
  test(`${name} that reads the gateways again updates the status`, async (t) => {
    let offline = true;
    const { gladys } = setup(t, {
      config: linkedConfig(),
      override: ({ url }) => (offline && url.pathname.endsWith('/features') ? OFFLINE : undefined),
    });
    await gladys.connect();
    assert.equal(gladys.lastStatus().connected, false);
    offline = false;
    await read(gladys);
    assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });
  });
}

test('a scan ending after the account was unlinked does not report it connected', async (t) => {
  const { vicare, gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  // A changed value, for the scan to have something to publish.
  vicare.setProperty(HEATPUMP_GATEWAY, '0', 'heating.dhw.temperature.main', 'value', 50);
  const { publishStates } = gladys;
  const reached = Promise.withResolvers();
  const answer = Promise.withResolvers();
  gladys.publishStates = async (states) => {
    reached.resolve();
    await answer.promise;
    return publishStates(states);
  };
  const scanning = gladys.handlers.scanRequest();
  await reached.promise;
  await gladys.handlers.configUpdated({ ...gladys.config, client_id: 'another-client' });
  answer.resolve();
  await scanning;
  assert.deepEqual(gladys.lastStatus(), { connected: false, message: MESSAGES.notLinked });
});

test('a status sent late never replaces a newer one', async (t) => {
  const { gladys } = setup(t, { config: linkedConfig() });
  const { setConnectionStatus } = gladys;
  const reached = Promise.withResolvers();
  const answer = Promise.withResolvers();
  gladys.setConnectionStatus = async (connected, message) => {
    if (connected) {
      reached.resolve();
      await answer.promise;
    }
    return setConnectionStatus(connected, message);
  };
  const connecting = gladys.connect();
  await reached.promise;
  const unlinking = gladys.handlers.configUpdated({ ...gladys.config, client_id: 'another' });
  await new Promise((resolve) => setImmediate(resolve));
  answer.resolve();
  await Promise.all([connecting, unlinking]);
  assert.deepEqual(gladys.lastStatus(), { connected: false, message: MESSAGES.notLinked });
});

test('the reading that follows a command updates the status', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let offline = false;
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      offline && url.pathname.endsWith(`/gateways/${HEATPUMP_GATEWAY}/features`)
        ? OFFLINE
        : undefined,
  });
  await gladys.connect();
  offline = true;
  await advance(t, 2 * 120_000);
  assert.match(gladys.lastStatus().message.en, /^1 of 2 gateway/);
  offline = false;
  const dhw = gladys.externalIds('dhw', `${HEATPUMP_GATEWAY}-0`);
  await gladys.handlers.setValue(
    { external_id: dhw.device },
    { external_id: dhw.feature('target-temperature') },
    48,
  );
  await advance(t, 15_000);
  assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });
});

test('a connection test restarts the refresh loop stopped by an authorization error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let refused = false;
  const { vicare, gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      refused && url.pathname.startsWith('/iot/')
        ? { status: 401, body: { error: 'EXPIRED TOKEN' } }
        : undefined,
  });
  await gladys.connect();
  refused = true;
  await advance(t, 2 * 120_000);
  assert.deepEqual(gladys.lastStatus(), { connected: false, message: MESSAGES.authExpired });

  refused = false;
  await gladys.handlers['action:test_connection']({});
  assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });
  vicare.requests.length = 0;
  await advance(t, 2 * 120_000);
  assert.equal(featureCalls(vicare).length, 2);
});

test('the status gives the reason of a gateway that is refused, not offline', async (t) => {
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      url.pathname.includes(`/gateways/${BOILER_GATEWAY}/`)
        ? { status: 403, body: { statusCode: 403, errorType: 'PACKAGE_NOT_PAID_FOR' } }
        : undefined,
  });
  await gladys.connect();
  const { connected, message } = gladys.lastStatus();
  assert.equal(connected, true);
  assert.match(message.en, /1 of 2 gateway\(s\) \(This feature needs a paid ViCare API plan\)/);
  assert.match(message.fr, /1 passerelle\(s\) sur 2/);
  assert.doesNotMatch(message.en, /unreachable|online/);
  const answer = await gladys.handlers['action:test_connection']({});
  assert.match(answer.en, /needs a paid ViCare API plan/);
  assert.doesNotMatch(answer.en, /unreachable/);
});

test('a command finds an appliance the account did not list at start-up', async (t) => {
  let time = Date.now();
  let partial = true;
  const { vicare, gladys } = setup(t, {
    config: linkedConfig({ token_expires_at: Number.MAX_SAFE_INTEGER }),
    now: () => time,
    override: ({ url }) => {
      if (!partial || !url.pathname.endsWith('/equipment/installations')) {
        return undefined;
      }
      const body = fixture('installations');
      const [installation] = body.data;
      installation.gateways = installation.gateways.filter((g) => g.serial !== BOILER_GATEWAY);
      return { status: 200, body };
    },
  });
  await gladys.connect();
  partial = false;
  const dhw = gladys.externalIds('dhw', `${BOILER_GATEWAY}-0`);
  const setpoint = () =>
    gladys.handlers.setValue(
      { external_id: dhw.device },
      { external_id: dhw.feature('target-temperature') },
      48,
    );
  // Not at every command: the Gladys thermostat sends one a minute.
  const calls = vicare.apiRequests().length;
  await assert.rejects(setpoint(), /has not answered yet/);
  assert.equal(vicare.apiRequests().length, calls);

  time += 3600 * 1000;
  await setpoint();
  assert.equal(vicare.commands().length, 1);
  assert.equal(gladys.discoveredDevices.length, 6);
});

test('commands received together for an unknown appliance share one discovery', async (t) => {
  let time = Date.now();
  let partial = true;
  const { vicare, gladys } = setup(t, {
    config: linkedConfig({ token_expires_at: Number.MAX_SAFE_INTEGER }),
    now: () => time,
    override: ({ url }) =>
      partial && url.pathname.endsWith('/equipment/installations')
        ? { status: 200, body: { data: [] } }
        : undefined,
  });
  await gladys.connect();
  partial = false;
  time += 3600 * 1000;
  const calls = vicare.apiRequests().length;
  const ids = gladys.externalIds('dhw', `${HEATPUMP_GATEWAY}-0`);
  const send = (key, value) =>
    gladys.handlers.setValue({ external_id: ids.device }, { external_id: ids.feature(key) }, value);
  await Promise.all([send('mode', 0), send('target-temperature', 48)]);
  assert.equal(vicare.commands().length, 2);
  // The installations and one call per gateway, once, then the two commands.
  assert.equal(vicare.apiRequests().length, calls + 3 + 2);
});

// An IAM accepting each refresh token once; `hold` holds back the first answer.
function singleUseIam({ hold }) {
  const used = new Set();
  return async ({ url, body }) => {
    if (!url.pathname.endsWith('/token')) {
      return undefined;
    }
    if (used.has(body.refresh_token)) {
      return { status: 400, body: { error: 'invalid_grant' } };
    }
    used.add(body.refresh_token);
    if (used.size === 1) {
      await hold();
    }
    return undefined;
  };
}

test('a reconnection during a token refresh does not send the refresh token twice', async (t) => {
  const reached = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const { gladys } = setup(t, {
    config: linkedConfig({ token_expires_at: 0 }),
    override: singleUseIam({
      hold: () => {
        reached.resolve();
        return answer.promise;
      },
    }),
  });
  const first = gladys.connect();
  await reached.promise;
  gladys.emit('disconnected');
  const second = gladys.connect();
  answer.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });
  assert.equal(gladys.config.refresh_token, 'refresh-1');
});

test('tokens Gladys could not store are kept, and stored at the next connection', async (t) => {
  const { gladys } = setup(t, {
    config: linkedConfig({ token_expires_at: 0 }),
    override: singleUseIam({ hold: async () => {} }),
  });
  const { setConfig } = gladys;
  gladys.setConfig = async () => {
    throw new Error('Gladys is restarting');
  };
  await gladys.connect();
  assert.equal(gladys.config.refresh_token, 'stored-refresh');
  assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });

  gladys.setConfig = setConfig;
  gladys.emit('disconnected');
  await gladys.connect();
  assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });
  assert.equal(gladys.config.refresh_token, 'refresh-1');
});

test('a client replaced during its token refresh does not overwrite the new account', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reached = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const { gladys } = setup(t, {
    config: linkedConfig({ token_expires_at: 0 }),
    override: ({ url, body }) => {
      if (!url.pathname.endsWith('/token') || body.grant_type !== 'refresh_token') {
        return undefined;
      }
      reached.resolve();
      return answer.promise;
    },
  });
  const first = gladys.connect();
  await reached.promise;
  const url = new URL(await gladys.handlers.oauthAuthorizeUrl('vicare_account', REDIRECT_URI));
  await gladys.handlers.oauthCallback('vicare_account', {
    code: 'abc',
    state: url.searchParams.get('state'),
    redirectUri: REDIRECT_URI,
  });
  const linked = gladys.config.refresh_token;
  answer.resolve();
  await first;
  assert.equal(gladys.config.refresh_token, linked);
});

// Emit 'connected', and call `meanwhile` while the config is being read.
async function connectWhileReadingConfig(gladys, meanwhile) {
  const { getConfig } = gladys;
  const reading = Promise.withResolvers();
  const answer = Promise.withResolvers();
  gladys.getConfig = async () => {
    gladys.getConfig = getConfig;
    const stored = await getConfig();
    reading.resolve();
    await answer.promise;
    return stored;
  };
  const connecting = gladys.connect();
  await reading.promise;
  await meanwhile();
  answer.resolve();
  await connecting;
}

test('a scan during a reconnection skips neither the new config nor the status', async (t) => {
  const { gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  gladys.emit('disconnected');
  gladys.config.poll_interval = 600;
  const reported = gladys.connectionStatuses.length;
  await connectWhileReadingConfig(gladys, () => gladys.handlers.scanRequest());
  // Gladys forgot the status when it restarted: it needs it again.
  assert.deepEqual(gladys.connectionStatuses.slice(reported), [
    { connected: true, message: undefined },
  ]);
  const content = await gladys.handlers['widget:heating_schedule']({
    settings: { circuit: boilerCircuit(gladys) },
  });
  assert.equal(content.ttl_seconds, 600);
});

test('an account linked during a reconnection is not forgotten', async (t) => {
  const { gladys } = setup(t, { config: { client_id: 'client-123' } });
  await gladys.connect();
  gladys.emit('disconnected');
  await connectWhileReadingConfig(gladys, async () => {
    const url = new URL(await gladys.handlers.oauthAuthorizeUrl('vicare_account', REDIRECT_URI));
    await gladys.handlers.oauthCallback('vicare_account', {
      code: 'abc',
      state: url.searchParams.get('state'),
      redirectUri: REDIRECT_URI,
    });
  });
  assert.deepEqual(gladys.lastStatus(), { connected: true, message: undefined });
});

// --- Dashboard widget ---------------------------------------------------------

const boilerCircuit = (gladys) =>
  gladys.externalIds('heating-circuit', `${BOILER_GATEWAY}-0-0`).device;

test('the widget shows the schedule of the chosen circuit without calling the API', async (t) => {
  const { vicare, gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  const calls = vicare.requests.length;
  const content = await gladys.handlers['widget:heating_schedule']({
    settings: { circuit: boilerCircuit(gladys) },
    language: 'fr',
    units: 'metric',
  });
  assert.equal(vicare.requests.length, calls);
  assert.equal(content.ttl_seconds, 120);
  assert.ok(content.components.some((c) => c.type === 'status'));
});

test('the widget explains a missing ViCare link', async (t) => {
  const { gladys } = setup(t, { config: { client_id: 'client-123' } });
  await gladys.connect();
  const content = await gladys.handlers['widget:heating_schedule']({ settings: {} });
  assert.deepEqual(content.components, [{ type: 'text', text: WIDGET_MESSAGES.notLinked }]);
});

test('the curve form sends setCurve within the constraints, then reads the gateway again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { vicare, gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  const message = await gladys.handlers['widgetAction:heating_schedule']('set_curve', undefined, {
    settings: { circuit: boilerCircuit(gladys) },
    values: { slope: 1.43, shift: 6 },
  });
  assert.deepEqual(vicare.commands(), [
    {
      feature: 'heating.circuits.0.heating.curve',
      command: 'setCurve',
      deviceId: '0',
      params: { slope: 1.4, shift: 6 },
    },
  ]);
  assert.equal(message.fr, 'Courbe de chauffe envoyée : pente 1.4, parallèle 6.');

  const calls = vicare.apiRequests().length;
  t.mock.timers.tick(15_000);
  for (let i = 0; i < 50; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(vicare.apiRequests().length, calls + 1);
  assert.deepEqual(gladys.widgetRefreshes, ['heating_schedule']);
});

test('on Gladys 5.1 the curve button arrives without the form: nothing is sent', async (t) => {
  const { vicare, gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  const message = await gladys.handlers['widgetAction:heating_schedule']('set_curve', undefined, {
    settings: { circuit: boilerCircuit(gladys) },
  });
  assert.deepEqual(message, WIDGET_MESSAGES.curveNeedsForm);
  assert.deepEqual(vicare.commands(), []);
});

test('the curve form refuses a device that is not a heating circuit', async (t) => {
  const { vicare, gladys } = setup(t, { config: linkedConfig() });
  await gladys.connect();
  const dhw = gladys.externalIds('dhw', `${BOILER_GATEWAY}-0`).device;
  await assert.rejects(
    gladys.handlers['widgetAction:heating_schedule']('set_curve', undefined, {
      settings: { circuit: dhw },
      values: { slope: 1.2, shift: 4 },
    }),
    /Choose a heating circuit/,
  );
  assert.deepEqual(vicare.commands(), []);
});

test('the widget is nudged after a successful refresh only', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let down = false;
  const { gladys } = setup(t, {
    config: linkedConfig(),
    override: ({ url }) =>
      down && url.pathname.includes('/features')
        ? { status: 503, body: { statusCode: 503, message: 'Unavailable' } }
        : undefined,
  });
  await gladys.connect();
  const run = async () => {
    t.mock.timers.tick(2 * 120 * 1000);
    for (let i = 0; i < 50; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  await run();
  assert.equal(gladys.widgetRefreshes.length, 1);
  down = true;
  await run();
  assert.equal(gladys.widgetRefreshes.length, 1);
});
