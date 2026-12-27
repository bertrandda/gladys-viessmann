// -----------------------------------------------------------------------------
// Device registry: turns the ViCare inventory into Gladys devices, keeps the
// latest features of every gateway, and routes the commands.
//
// Each heating appliance gives up to three kinds of Gladys devices:
//   - ./heatingCircuit.js  one thermostat per heating circuit
//   - ./dhw.js             the hot water (water heater)
//   - ./heatGenerator.js   the boiler / heat pump sensors
// -----------------------------------------------------------------------------

import { FeatureSet, featuresOfDevice } from '../vicare/features.js';
import { buildDhw } from './dhw.js';
import { buildHeatGenerator } from './heatGenerator.js';
import { buildHeatingCircuits } from './heatingCircuit.js';
import { modelLabel } from './unit.js';

/**
 * Every Gladys device of an inventory.
 * @param {object} gladys
 * @param {{ gateways: import('../inventory.js').Gateway[] }} inventory
 */
export function buildUnits(gladys, inventory) {
  const units = [];
  for (const gateway of inventory.gateways) {
    if (!gateway.features) {
      continue;
    }
    for (const device of gateway.devices) {
      const appliance = {
        features: new FeatureSet(featuresOfDevice(gateway.features, device.id)),
        target: {
          installationId: gateway.installationId,
          gatewaySerial: gateway.serial,
          deviceId: device.id,
        },
        model: modelLabel(device.modelId),
      };
      units.push(
        ...buildHeatingCircuits(gladys, appliance),
        buildDhw(gladys, appliance),
        buildHeatGenerator(gladys, appliance),
      );
    }
  }
  return units.filter(Boolean);
}

export class DeviceRegistry {
  constructor(gladys) {
    this.gladys = gladys;
    this.units = [];
    this.byExternalId = new Map();
    // Gateway serial -> { installationId, serial, devices, features, error }.
    // `features` stays null until the gateway answered once, `error` says why
    // its last reading failed.
    this.gateways = new Map();
  }

  /**
   * Replace the inventory (after a discovery). A gateway that did not answer
   * is kept, so the poller finds it when it comes back; if it answered before,
   * its appliances and last values stay too.
   */
  update(inventory) {
    const previous = this.gateways;
    this.gateways = new Map(
      inventory.gateways.map((gateway) => [
        gateway.serial,
        {
          ...gateway,
          features: gateway.features ?? previous.get(gateway.serial)?.features ?? null,
        },
      ]),
    );
    this.units = buildUnits(this.gladys, { gateways: [...this.gateways.values()] });
    this.byExternalId = new Map(this.units.map((unit) => [unit.externalId, unit]));
  }

  /** The `publishDiscoveredDevices` payload. */
  definitions() {
    return this.units.map((unit) => unit.definition);
  }

  has(deviceExternalId) {
    return this.byExternalId.has(deviceExternalId);
  }

  /** The unit of a Gladys device external id, undefined when unknown. */
  unit(deviceExternalId) {
    return this.byExternalId.get(deviceExternalId);
  }

  /** Gateways to poll. `answered`: read at least once since the start. */
  gatewayList() {
    return [...this.gateways.values()].map(({ installationId, serial, features }) => ({
      installationId,
      serial,
      answered: Boolean(features),
    }));
  }

  /**
   * Store fresh features of a gateway (from a poll). What it did not report so
   * far (gateway offline, appliance still starting) joins the devices.
   * @returns {boolean} Whether the devices changed, to publish them to Gladys.
   */
  setGatewayFeatures(serial, features) {
    const gateway = this.gateways.get(serial);
    if (!gateway) {
      return false;
    }
    gateway.features = features;
    gateway.error = null;
    let changed = false;
    for (const fresh of buildUnits(this.gladys, { gateways: [gateway] })) {
      const known = this.unit(fresh.externalId);
      const unit = known?.completedWith(fresh) ?? fresh;
      if (unit !== known) {
        this.byExternalId.set(unit.externalId, unit);
        changed = true;
      }
    }
    if (changed) {
      this.units = [...this.byExternalId.values()];
    }
    return changed;
  }

  /** This gateway could not be read: its last values are kept. */
  setGatewayError(serial, error) {
    const gateway = this.gateways.get(serial);
    if (gateway) {
      gateway.error = error;
    }
  }

  /** Number of gateways, and the errors of those whose last reading failed. */
  readings() {
    const gateways = [...this.gateways.values()];
    return {
      total: gateways.length,
      errors: gateways.map((gateway) => gateway.error).filter(Boolean),
    };
  }

  /** Latest features of the appliance a unit belongs to. */
  featuresOf(target) {
    const entities = this.gateways.get(target.gatewaySerial)?.features ?? [];
    return new FeatureSet(featuresOfDevice(entities, target.deviceId));
  }

  /**
   * Current states of every device, or of the devices of one gateway. Those of
   * a gateway that cannot be read are left out: Gladys dates a state when it
   * receives it, so an old value would enter the history as a fresh one.
   * @param {string} [gatewaySerial]
   */
  states(gatewaySerial) {
    return this.units
      .filter((unit) => !gatewaySerial || unit.target.gatewaySerial === gatewaySerial)
      .filter((unit) => !this.gateways.get(unit.target.gatewaySerial)?.error)
      .flatMap((unit) => unit.readStates(this.featuresOf(unit.target)));
  }

  /**
   * Run a Gladys command on the appliance. Resolves with the gateway it
   * touched and the value to publish.
   * @param {{ external_id: string }} device
   * @param {{ external_id: string }} feature
   * @param {number} value
   * @param {import('../vicare/client.js').ViCareClient} client
   */
  async setValue(device, feature, value, client) {
    const unit = this.byExternalId.get(device.external_id);
    const spec = unit?.specFor(feature.external_id);
    if (!spec?.write) {
      throw new Error(`No command for ${feature.external_id}`);
    }
    const { target } = unit;
    const published = await spec.write(Number(value), {
      features: this.featuresOf(target),
      target,
      run: (featureName, command, params) =>
        client.executeCommand({
          installationId: target.installationId,
          gatewaySerial: target.gatewaySerial,
          deviceId: target.deviceId,
          feature: featureName,
          command,
          params,
        }),
    });
    return { gatewaySerial: target.gatewaySerial, published };
  }
}
