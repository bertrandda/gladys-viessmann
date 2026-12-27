// -----------------------------------------------------------------------------
// Refresh loop: reads the features of every gateway and publishes the states
// that changed.
//
// Our own timer rather than Gladys' `onPoll`: the ViCare free plan allows
// 1450 calls a day, and one call returns every device of a gateway. The
// interval is the user's setting multiplied by the number of gateways, so the
// daily number of calls does not grow with the installation.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import {
  ViCareAuthError,
  ViCareDeviceCommunicationError,
  ViCareRateLimitError,
  isAccountError,
} from './vicare/errors.js';

const logger = createLogger({ name: 'poller' });

// Re-send an unchanged value this often, so a stable value stays recent in Gladys.
const HEARTBEAT_MS = 30 * 60 * 1000;
// After a command, read the appliance again once it had time to apply it.
const REFRESH_AFTER_COMMAND_MS = 15_000;
// Margin after the quota reset date before calling again.
const RATE_LIMIT_MARGIN_MS = 60_000;
// Gladys accepts at most 100 states per request.
const MAX_STATES_PER_REQUEST = 100;

export class Poller {
  /**
   * @param {object} options
   * @param {object} options.gladys - SDK instance.
   * @param {import('./vicare/client.js').ViCareClient} options.client
   * @param {import('./devices/index.js').DeviceRegistry} options.registry
   * @param {number} options.intervalSeconds - Refresh interval for one gateway.
   * @param {(error: Error | null) => void} [options.onResult] - Outcome of every refresh.
   * @param {() => void} [options.onRefreshed] - Fresh features are in the registry.
   * @param {() => Promise<void>} [options.onNewDevices] - A gateway reported new
   *   appliances: the registry holds more devices.
   * @param {() => number} [options.now]
   */
  constructor({
    gladys,
    client,
    registry,
    intervalSeconds,
    onResult = () => {},
    onRefreshed = () => {},
    onNewDevices = async () => {},
    now = Date.now,
  }) {
    this.gladys = gladys;
    this.client = client;
    this.registry = registry;
    this.intervalSeconds = intervalSeconds;
    this.onResult = onResult;
    this.onRefreshed = onRefreshed;
    this.onNewDevices = onNewDevices;
    this.now = now;
    this.running = false;
    this.timer = null;
    this.soonTimer = null;
    this.soonGateways = new Set();
    // Feature external id -> { state, at } of the last value Gladys accepted.
    this.lastPublished = new Map();
  }

  /** Delay between two refreshes, in ms. */
  intervalMs() {
    return this.intervalSeconds * 1000 * Math.max(1, this.registry.gatewayList().length);
  }

  /**
   * Publish the states already known (from the discovery), then refresh on
   * schedule.
   */
  async start() {
    this.running = true;
    await this.publish(this.registry.states());
    this.schedule(this.intervalMs());
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    clearTimeout(this.soonTimer);
    this.timer = null;
    this.soonTimer = null;
    this.soonGateways.clear();
  }

  /** Apply a new interval setting from the next refresh on. */
  setIntervalSeconds(seconds) {
    this.intervalSeconds = seconds;
    if (this.running) {
      this.schedule(this.intervalMs());
    }
  }

  schedule(delay) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), delay);
  }

  async tick() {
    if (!this.running) {
      return;
    }
    let failure = null;
    try {
      await this.refreshGateways(this.registry.gatewayList());
    } catch (err) {
      failure = err;
    }
    // Stopped meanwhile (Gladys gone, another account...): nothing to report.
    if (!this.running) {
      return;
    }
    let delay = this.intervalMs();
    if (failure) {
      delay = this.handleError(failure);
    } else {
      this.onResult(null);
    }
    if (delay !== null) {
      this.schedule(delay);
    }
  }

  /**
   * Read a gateway again shortly, after a command. Requests within the delay
   * are merged into one call per gateway.
   * @param {string} gatewaySerial
   */
  refreshSoon(gatewaySerial) {
    this.soonGateways.add(gatewaySerial);
    if (this.soonTimer || !this.running) {
      return;
    }
    this.soonTimer = setTimeout(async () => {
      this.soonTimer = null;
      const serials = [...this.soonGateways];
      this.soonGateways.clear();
      const gateways = this.registry.gatewayList().filter((g) => serials.includes(g.serial));
      try {
        await this.refreshGateways(gateways);
      } catch (err) {
        if (!this.running) {
          return;
        }
        const delay = this.handleError(err);
        if (this.running && delay !== null) {
          this.schedule(Math.max(delay, this.intervalMs()));
        }
      }
    }, REFRESH_AFTER_COMMAND_MS);
  }

  /**
   * Read gateways in turn. One that cannot be read keeps its last values and
   * does not hold back the next ones. Throws when the whole account is refused
   * (dead token, exhausted quota), or when no gateway could be read and not
   * because they are offline: the API itself is failing.
   * @param {{ installationId: number | string, serial: string }[]} gateways
   */
  async refreshGateways(gateways) {
    let refreshed = 0;
    let failure = null;
    for (const gateway of gateways) {
      if (!this.running) {
        return;
      }
      try {
        await this.refreshGateway(gateway);
        refreshed += 1;
      } catch (err) {
        if (isAccountError(err)) {
          throw err;
        }
        logger.warn(`Gateway ${gateway.serial} could not be read: ${err.message}`);
        this.registry.setGatewayUnreachable(gateway.serial);
        if (!(err instanceof ViCareDeviceCommunicationError)) {
          failure ??= err;
        }
      }
    }
    if (refreshed > 0) {
      this.onRefreshed();
    } else if (failure) {
      throw failure;
    }
  }

  async refreshGateway({ installationId, serial }) {
    const features = await this.client.getGatewayFeatures(installationId, serial);
    if (this.registry.setGatewayFeatures(serial, features)) {
      await this.onNewDevices();
    }
    await this.publish(this.registry.states(serial));
  }

  /**
   * Report a failed refresh and choose when to try again: after the quota
   * reset, never (the account must be linked again), or at the next interval.
   * @returns {number | null} Delay before the next refresh, null to stop.
   */
  handleError(err) {
    this.onResult(err);
    if (err instanceof ViCareRateLimitError) {
      logger.warn(`${err.message}, next refresh after ${new Date(err.resetAt).toISOString()}`);
      return Math.max(err.resetAt - this.now() + RATE_LIMIT_MARGIN_MS, this.intervalMs());
    }
    if (err instanceof ViCareAuthError) {
      logger.error(`${err.message}: polling stopped until the account is linked again`);
      this.stop();
      return null;
    }
    logger.error('Refresh failed', err.message);
    return this.intervalMs();
  }

  /**
   * Forget what was published for a device, so its states go out again: Gladys
   * drops the states of a feature until the user creates the device.
   * @param {string} deviceExternalId
   */
  forget(deviceExternalId) {
    for (const id of this.lastPublished.keys()) {
      if (id.startsWith(`${deviceExternalId}:`)) {
        this.lastPublished.delete(id);
      }
    }
  }

  /**
   * Publish the states that changed since the last accepted publication (or
   * older than the heartbeat). A refused batch is not remembered, so it is
   * sent again next time.
   * @param {{ device_feature_external_id: string, state: number }[]} states
   * @param {{ force?: boolean }} [options] - `force`: send unchanged values too.
   */
  async publish(states, { force = false } = {}) {
    const now = this.now();
    const changed = states.filter(({ device_feature_external_id: id, state }) => {
      const last = this.lastPublished.get(id);
      return force || !last || last.state !== state || now - last.at >= HEARTBEAT_MS;
    });
    for (let i = 0; i < changed.length; i += MAX_STATES_PER_REQUEST) {
      const batch = changed.slice(i, i + MAX_STATES_PER_REQUEST);
      try {
        await this.gladys.publishStates(batch);
      } catch (err) {
        logger.warn(`Gladys refused ${batch.length} states: ${err.message}`);
        continue;
      }
      for (const { device_feature_external_id: id, state } of batch) {
        this.lastPublished.set(id, { state, at: now });
      }
    }
  }
}
