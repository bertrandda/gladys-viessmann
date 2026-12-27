// -----------------------------------------------------------------------------
// Integration wiring: registers every SDK handler on a Gladys client.
//
// Kept apart from index.js so the tests can drive it with a fake Gladys and a
// fake `fetch`. Lifecycle:
//   1. on connection, read the config; without a client id or a linked
//      account, say so in the Configuration screen and wait;
//   2. otherwise discover the appliances, publish the Gladys devices, and
//      start the refresh loop (src/poller.js);
//   3. the "Connect" button runs the OAuth2 flow (onOAuthAuthorizeUrl /
//      onOAuthCallback), then step 2.
// The dashboard widget (src/widgets/heatingSchedule.js) reads the features the
// refresh loop keeps, and is nudged after each refresh.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { testConnection } from './actions.js';
import { CLEARED_TOKENS, normalizeConfig, sameTokens, tokensOf } from './config.js';
import { DeviceRegistry } from './devices/index.js';
import { discoverInventory } from './inventory.js';
import {
  COMMAND_ERRORS,
  MESSAGES,
  OAUTH_ERRORS,
  WIDGET_MESSAGES,
  curveSetMessage,
  errorMessage,
  gatewaysMessage,
} from './messages.js';
import { Poller } from './poller.js';
import { ViCareClient } from './vicare/client.js';
import { ViCareAuthError, ViCareRateLimitError } from './vicare/errors.js';
import { PendingAuthorizations, buildAuthorizeUrl, exchangeCode } from './vicare/oauth.js';
import {
  SET_CURVE_ACTION,
  WIDGET_KEY,
  curveCommand,
  curveFeature,
  curveParams,
  messageContent,
  scheduleContent,
} from './widgets/heatingSchedule.js';

const logger = createLogger({ name: 'viessmann' });

// After a failed start (API down...), try again this late.
const RETRY_DELAY_MS = 5 * 60 * 1000;
const RATE_LIMIT_MARGIN_MS = 60_000;
// A command for an unknown appliance reads the account again, this often at
// most: the Gladys thermostat sends one a minute as long as it is refused.
const REDISCOVERY_INTERVAL_MS = 60 * 60 * 1000;

/**
 * @param {object} gladys - GladysIntegration instance (or a test double).
 * @param {{ fetch?: typeof fetch, now?: () => number }} [deps]
 * @returns {{ stop: () => void }}
 */
export function registerHandlers(
  gladys,
  { fetch: fetchImpl = globalThis.fetch, now = Date.now } = {},
) {
  const pending = new PendingAuthorizations({ now });
  const registry = new DeviceRegistry(gladys);
  let config = normalizeConfig();
  let client = null;
  let poller = null;
  let retryTimer = null;
  let lastStatus = null;
  let statusSending = Promise.resolve();
  // Incremented by every stop: a start still waiting for ViCare compares it to
  // know that it was stopped or replaced meanwhile.
  let generation = 0;
  // Incremented when Gladys comes or leaves.
  let connection = 0;
  // The start in progress, if any.
  let initializing = null;
  // The discovery in progress next to the refresh loop, if any.
  let rediscovering = null;
  let lastDiscoveryAt = 0;

  // --- Helpers ----------------------------------------------------------------

  /**
   * Connection status of the Configuration screen, sent only when it changes.
   * One request at a time: Gladys keeps the last one it receives.
   */
  function reportStatus(connected, message) {
    const key = JSON.stringify([connected, message ?? null]);
    if (key !== lastStatus) {
      lastStatus = key;
      statusSending = statusSending.then(() => sendStatus(key, connected, message));
    }
    return statusSending;
  }

  async function sendStatus(key, connected, message) {
    // Replaced while the previous one was being sent.
    if (key !== lastStatus) {
      return;
    }
    try {
      await gladys.setConnectionStatus(connected, message);
    } catch (err) {
      if (key === lastStatus) {
        lastStatus = null;
      }
      logger.warn('Could not report the connection status', err.message);
    }
  }

  /** ViCare answers: connected, unless no gateway can be read. */
  function reportConnected() {
    const { total, errors } = registry.readings();
    const someWork = total === 0 || errors.length < total;
    return reportStatus(someWork, gatewaysMessage({ total, errors }));
  }

  function readiness() {
    if (!config.client_id) {
      return 'missing-client-id';
    }
    return client?.linked ? 'ok' : 'not-linked';
  }

  /** Store tokens in Gladys. When it fails they stay in `config`, see withHeldTokens. */
  async function saveTokens(tokens) {
    try {
      await gladys.setConfig(tokens);
    } catch (err) {
      logger.warn('Could not store the ViCare tokens, trying again later', err.message);
    }
  }

  /**
   * A config read from Gladys, with the tokens we hold for the same client: only
   * the integration writes them, so the stored ones are never newer, and they
   * are older when Gladys could not store the last ones.
   */
  function withHeldTokens(stored) {
    const held = tokensOf(config);
    const linked = Boolean(held.refresh_token || held.access_token);
    if (!linked || stored.client_id !== config.client_id) {
      return stored;
    }
    return { ...stored, ...held };
  }

  /**
   * The ViCare client of the current config. It is kept as long as its
   * credentials are: a start replacing another one shares its token refresh,
   * instead of sending the same refresh token a second time.
   */
  function createClient() {
    const credentials = { clientId: config.client_id, tokens: tokensOf(config) };
    if (client?.uses(credentials)) {
      return;
    }
    const created = new ViCareClient({
      ...credentials,
      fetch: fetchImpl,
      now,
      saveTokens: async (tokens) => {
        // Replaced during the refresh: these are the tokens of the old account.
        if (client !== created) {
          return;
        }
        config = { ...config, ...tokens };
        await saveTokens(tokens);
      },
    });
    client = created;
  }

  /** Read the appliances and publish the Gladys devices. */
  async function discover() {
    const startedAs = generation;
    lastDiscoveryAt = now();
    const inventory = await discoverInventory(client);
    // Stopped or restarted meanwhile, maybe for another account: the registry
    // belongs to the newer start.
    if (startedAs === generation) {
      registry.update(inventory);
      await gladys.publishDiscoveredDevices(registry.definitions());
      logger.info(
        `${registry.units.length} device(s) published for ${inventory.gateways.length} gateway(s)`,
      );
    }
    return { ...inventory, unitCount: registry.units.length };
  }

  /**
   * Read the account again while the refresh loop runs. Callers arriving
   * during the discovery share it.
   */
  function rediscover() {
    if (!rediscovering) {
      const run = discoverAgain(generation).finally(() => {
        if (rediscovering === run) {
          rediscovering = null;
        }
      });
      rediscovering = run;
    }
    return rediscovering;
  }

  async function discoverAgain(startedAs) {
    const result = await discover();
    if (startedAs === generation) {
      await poller.publish(registry.states());
    }
    // Checked again: stopped or restarted meanwhile (Gladys gone, account
    // unlinked or refused...), the status is no longer ours to report.
    if (startedAs === generation && poller.running) {
      poller.postpone();
      await reportConnected();
    }
    return result;
  }

  /** A gateway reported more than it did so far: publish the devices again. */
  async function publishNewDevices() {
    try {
      await gladys.publishDiscoveredDevices(registry.definitions());
    } catch (err) {
      // Only the Discovery screen misses them, until the next scan.
      logger.warn('Could not publish the new devices', err.message);
    }
  }

  /** Ask the open dashboards to read the widget again. */
  function refreshWidget() {
    try {
      gladys.requestWidgetRefresh(WIDGET_KEY);
    } catch (err) {
      logger.warn('Could not nudge the dashboard widget', err.message);
    }
  }

  function stopAll() {
    generation += 1;
    rediscovering = null;
    poller?.stop();
    poller = null;
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  /**
   * Discover, then poll. Throws when the discovery fails, once the failure is
   * reported and the next try scheduled.
   */
  function initialize() {
    stopAll();
    const run = discoverAndPoll(generation).finally(() => {
      if (initializing === run) {
        initializing = null;
      }
    });
    initializing = run;
    return run;
  }

  async function discoverAndPoll(startedAs) {
    let result;
    try {
      result = await discover();
    } catch (err) {
      if (startedAs === generation) {
        await initializationFailed(err);
      }
      throw err;
    }
    // Gladys left, or another start took over during the discovery: a second
    // loop would run next to the other one, and nothing would ever stop it.
    if (startedAs !== generation) {
      return result;
    }
    poller = new Poller({
      gladys,
      client,
      registry,
      intervalSeconds: config.poll_interval,
      now,
      onResult: (err) => (err ? reportStatus(false, errorMessage(err)) : reportConnected()),
      onRefreshed: refreshWidget,
      onNewDevices: publishNewDevices,
    });
    await poller.start();
    if (startedAs === generation) {
      await reportConnected();
    }
    return result;
  }

  /** (Re)start from the current config, retrying later on a transient failure. */
  async function start() {
    stopAll();
    createClient();
    const state = readiness();
    if (state !== 'ok') {
      await reportStatus(
        false,
        state === 'missing-client-id' ? MESSAGES.missingClientId : MESSAGES.notLinked,
      );
      return;
    }
    try {
      await initialize();
    } catch {
      // Already reported, and retried later (initializationFailed).
    }
  }

  /** Report a failed initialization and retry later, unless the user must act. */
  async function initializationFailed(err) {
    logger.error('Initialization failed', err.message);
    if (!(err instanceof ViCareAuthError)) {
      const delay =
        err instanceof ViCareRateLimitError
          ? Math.max(err.resetAt - now() + RATE_LIMIT_MARGIN_MS, RETRY_DELAY_MS)
          : RETRY_DELAY_MS;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => start(), delay);
    }
    await reportStatus(false, errorMessage(err));
  }

  // --- Connection lifecycle ---------------------------------------------------

  gladys.on('connected', async () => {
    connection += 1;
    const current = connection;
    try {
      let stored;
      let known;
      do {
        known = config;
        stored = normalizeConfig(await gladys.getConfig());
        // Gladys left again, or a newer connection takes care of the start.
        if (current !== connection) {
          return;
        }
        // Changed while it was read (account linked, new settings...): the
        // answer may be older than what we know.
      } while (config !== known);
      config = withHeldTokens(stored);
      if (!sameTokens(config, stored)) {
        await saveTokens(tokensOf(config));
        if (current !== connection) {
          return;
        }
      }
      // Gladys may have restarted: tell it the status again.
      lastStatus = null;
      await start();
    } catch (err) {
      logger.error('Post-connection initialization failed', err.message);
    }
  });

  // Nothing to publish to while Gladys is away: spare the API quota.
  gladys.on('disconnected', () => {
    connection += 1;
    stopAll();
  });

  // --- Account linking (manifest field `vicare_account`, type oauth2) --------

  gladys.onOAuthAuthorizeUrl(async (_key, redirectUri) => {
    // The client id may have been saved a second ago: read the stored one.
    const { client_id: clientId } = normalizeConfig(await gladys.getConfig());
    if (!clientId) {
      throw new Error(OAUTH_ERRORS.saveClientIdFirst);
    }
    const { state, verifier } = pending.create(clientId);
    return buildAuthorizeUrl({ clientId, redirectUri, state, verifier });
  });

  gladys.onOAuthCallback(async (_key, { code, state, redirectUri }) => {
    const authorization = pending.consume(state);
    if (!authorization) {
      throw new Error(OAUTH_ERRORS.unknownAuthorization);
    }
    const tokens = await exchangeCode(fetchImpl, {
      clientId: authorization.clientId,
      code,
      redirectUri,
      verifier: authorization.verifier,
      now,
    });
    if (!tokens.refresh_token) {
      logger.warn('No refresh token received: the link will last one hour');
    }
    const stored = { ...tokens, refresh_token: tokens.refresh_token ?? '' };
    await gladys.setConfig(stored);
    config = { ...config, client_id: authorization.clientId, ...stored };
    logger.info('ViCare account linked');
    await start();
  });

  // --- Devices ----------------------------------------------------------------

  gladys.onScanRequest(async () => {
    if (readiness() !== 'ok') {
      logger.warn('Scan ignored: no ViCare account linked');
      return;
    }
    if (!poller?.running) {
      await start();
      return;
    }
    await rediscover();
  });

  /** Wait for an appliance that may still be found. Throws when it is not. */
  async function findAppliance(externalId) {
    while (!registry.has(externalId)) {
      const discoveryDue = now() - lastDiscoveryAt >= REDISCOVERY_INTERVAL_MS;
      if (initializing) {
        // The start in progress, then the one that may replace it.
        await initializing.catch(() => {});
      } else if (poller?.running && (rediscovering || discoveryDue)) {
        // The refresh loop finds the appliances of the gateways it knows. Only
        // a discovery finds a gateway the account did not list.
        await rediscover();
      } else {
        throw new Error(COMMAND_ERRORS.notAvailable);
      }
    }
  }

  gladys.onSetValue(async (device, feature, value) => {
    if (readiness() !== 'ok') {
      throw new Error('No ViCare account linked');
    }
    await findAppliance(device.external_id);
    const { gatewaySerial, published } = await registry.setValue(device, feature, value, client);
    logger.info(`Command ${feature.external_id} <- ${value}`);
    if (published !== undefined) {
      const states = [{ device_feature_external_id: feature.external_id, state: published }];
      // Even unchanged (value brought back within the limits...): Gladys shows
      // the requested value until it receives the applied one.
      await (poller ? poller.publish(states, { force: true }) : gladys.publishStates(states));
    }
    poller?.refreshSoon(gatewaySerial);
  });

  // Gladys drops the states of a device until the user creates it: send them
  // again as soon as it exists (or changed).
  const resendStates = async (device) => {
    if (!poller) {
      return;
    }
    poller.forget(device.external_id);
    await poller.publish(registry.states());
  };
  gladys.onDeviceCreated(resendStates);
  gladys.onDeviceUpdated(resendStates);

  // --- Configuration ----------------------------------------------------------

  gladys.onConfigUpdated(async (raw) => {
    const next = withHeldTokens(normalizeConfig(raw));
    const clientChanged = next.client_id !== config.client_id;
    const intervalChanged = next.poll_interval !== config.poll_interval;
    const wasLinked = Boolean(client?.linked || tokensOf(config).refresh_token);
    config = next;
    if (clientChanged) {
      // Tokens belong to the client that issued them.
      if (wasLinked) {
        await gladys.setConfig(CLEARED_TOKENS);
        config = { ...config, ...CLEARED_TOKENS };
      }
      await start();
    } else if (intervalChanged) {
      poller?.setIntervalSeconds(config.poll_interval);
    }
  });

  // --- Dashboard widget -------------------------------------------------------

  gladys.onWidgetGet(WIDGET_KEY, async ({ settings } = {}) => {
    const ttlSeconds = config.poll_interval;
    if (readiness() !== 'ok') {
      return messageContent(WIDGET_MESSAGES.notLinked, ttlSeconds);
    }
    const unit = registry.unit(settings?.circuit);
    return scheduleContent({
      unit,
      features: unit && registry.featuresOf(unit.target),
      ttlSeconds,
    });
  });

  gladys.onWidgetAction(WIDGET_KEY, async (actionKey, _params, { settings, values } = {}) => {
    if (actionKey !== SET_CURVE_ACTION) {
      throw new Error(`Unknown widget action ${actionKey}`);
    }
    if (readiness() !== 'ok') {
      return WIDGET_MESSAGES.notLinked;
    }
    // A Gladys 5.1 core relays the tap without the form.
    if (values === undefined) {
      return WIDGET_MESSAGES.curveNeedsForm;
    }
    const unit = registry.unit(settings?.circuit);
    const circuit = unit?.target.circuit;
    if (circuit === undefined) {
      throw new Error('Choose a heating circuit in the widget settings');
    }
    const { target } = unit;
    const command = curveCommand(registry.featuresOf(target), circuit);
    if (!command) {
      throw new Error('The heating curve of this circuit cannot be changed');
    }
    const params = curveParams(command, values);
    if (!params) {
      throw new Error('The slope and the shift must be numbers');
    }
    await client.executeCommand({
      installationId: target.installationId,
      gatewaySerial: target.gatewaySerial,
      deviceId: target.deviceId,
      feature: curveFeature(circuit),
      command: 'setCurve',
      params,
    });
    logger.info(
      `Heating curve of circuit ${circuit} <- slope ${params.slope}, shift ${params.shift}`,
    );
    poller?.refreshSoon(target.gatewaySerial);
    return curveSetMessage(params);
  });

  // --- Actions ----------------------------------------------------------------

  gladys.onAction('test_connection', () =>
    testConnection({
      ready: readiness,
      discover: async () => {
        // Not running (failed start, authorization refused): a successful test
        // starts it.
        return poller?.running ? rediscover() : initialize();
      },
    }),
  );

  return { stop: stopAll };
}
