import { createClient } from '@craftops/api-client';
import * as Device from 'expo-device';
import { Platform } from 'react-native';

import { confirmed } from './perform';
import { signIn } from './session';

// Before pairing there is no token and no session: a throwaway client for the two unauthenticated calls.
const anonymous = (serverUrl: string) => createClient({ baseUrl: serverUrl, getToken: () => null }).api;

export const defaultDeviceName = () => Device.deviceName ?? Device.modelName ?? 'Phone';

/** `/health`: proves the address is a CraftOps server and says which version and mode. Rejects with the real error. */
export const probeServer = (serverUrl: string) => anonymous(serverUrl).health();

/** Exchanges a pairing code for a device token and stores it. Resolves to the error message, or null when paired. */
export function pairDevice(serverUrl: string, code: string, deviceName: string): Promise<string | null> {
  return confirmed(async () => {
    const result = await anonymous(serverUrl).pair({ code, deviceName, platform: Platform.OS === 'ios' ? 'ios' : 'android' });
    signIn(serverUrl, result);
  });
}
