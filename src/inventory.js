// -----------------------------------------------------------------------------
// Inventory of the ViCare account: installations -> gateways -> heating
// appliances, plus the current features of each gateway.
//
// Costs 1 call for the installations + 1 per gateway (the features of every
// device behind a gateway come in a single call).
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { ViCareDeviceCommunicationError, isAccountError } from './vicare/errors.js';

const logger = createLogger({ name: 'inventory' });

// The appliances this integration maps. Gateways, room controls, ventilation
// units and energy systems are listed by the API too, and left aside.
const SUPPORTED_DEVICE_TYPES = ['heating'];

/**
 * @typedef {object} Gateway
 * @property {number | string} installationId
 * @property {string} serial
 * @property {{ id: string, modelId: string, status?: string }[]} devices - Supported appliances.
 * @property {object[] | null} features - Features of the gateway, null when it could not be read.
 * @property {Error | null} error - Why it could not be read.
 */

/**
 * List the supported appliances of the account and read their features.
 * @param {import('./vicare/client.js').ViCareClient} client
 * @returns {Promise<{ installationCount: number, gateways: Gateway[] }>}
 */
export async function discoverInventory(client) {
  const installations = await client.getInstallations();
  const gateways = [];
  for (const installation of installations) {
    for (const gateway of installation.gateways ?? []) {
      const devices = (gateway.devices ?? [])
        .filter((device) => SUPPORTED_DEVICE_TYPES.includes(device.deviceType))
        .map((device) => ({
          id: String(device.id),
          modelId: device.modelId ?? '',
          status: device.status,
        }));
      if (devices.length > 0) {
        gateways.push({
          installationId: installation.id,
          serial: String(gateway.serial),
          devices,
          features: null,
          error: null,
        });
      }
    }
  }

  let failure = null;
  for (const gateway of gateways) {
    try {
      gateway.features = await client.getGatewayFeatures(gateway.installationId, gateway.serial);
    } catch (err) {
      if (isAccountError(err)) {
        throw err;
      }
      // A gateway that cannot be read must not hide the other ones: the poller
      // tries it again, its appliances join the devices when it answers.
      logger.warn(`Gateway ${gateway.serial} could not be read, skipped: ${err.message}`);
      gateway.error = err;
      if (!(err instanceof ViCareDeviceCommunicationError)) {
        failure ??= err;
      }
    }
  }
  // Nothing could be read, and not because the gateways are offline: the API
  // itself is failing.
  if (failure && gateways.every((gateway) => !gateway.features)) {
    throw failure;
  }

  return { installationCount: installations.length, gateways };
}
