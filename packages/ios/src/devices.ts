// Listing simulators and devices from simctl, xcdevice and devicectl.
import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceInfo, DeviceSelector, InstalledApp } from '@astur-mobile/protocol';
import { delay } from '@astur-mobile/core';
import { run } from './command.js';

interface SimctlDevicesJson {
  devices: Record<string, Array<{
    name: string;
    udid: string;
    state: string;
    isAvailable?: boolean;
    availabilityError?: string;
  }>>;
}

type XcdeviceListJson = Array<{
  architecture?: string;
  available?: boolean;
  identifier?: string;
  modelName?: string;
  name?: string;
  operatingSystemVersion?: string;
  platform?: string;
  simulator?: boolean;
}>;

interface DevicectlDevicesJson {
  result?: {
    devices?: DevicectlDeviceJson[];
  };
}

interface DevicectlDeviceJson {
  identifier?: string;
  connectionProperties?: {
    pairingState?: string;
    tunnelState?: string;
    transportType?: string;
  };
  deviceProperties?: {
    bootState?: string;
    developerModeStatus?: string;
    name?: string;
    osVersionNumber?: string;
  };
  hardwareProperties?: {
    marketingName?: string;
    platform?: string;
    /** "physical" for a real device. */
    reality?: string;
    udid?: string;
  };
}

export interface DevicectlAppsJson {
  result?: {
    apps?: DevicectlAppInfo[];
  };
}

export interface DevicectlAppInfo {
  bundleIdentifier?: string;
  name?: string;
  url?: string;
}

export interface DevicectlProcessesJson {
  result?: {
    runningProcesses?: Array<{
      executable?: string;
      processIdentifier?: number;
    }>;
  };
}

export interface DevicectlLockStateJson {
  result?: {
    lockState?: string;
    locked?: boolean;
  };
}

export async function runDevicectlJson<T>(xcrunPath: string, args: readonly string[]): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const path = join(tmpdir(), `astur-devicectl-${process.pid}-${Date.now()}-${randomUUID()}.json`);
    try {
      await run(xcrunPath, ['devicectl', ...args, '--json-output', path, '--quiet']);
      return JSON.parse(await readFile(path, 'utf8')) as T;
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await delay(750 * attempt);
      }
    } finally {
      await unlink(path).catch(() => undefined);
    }
  }

  throw lastError;
}

export function parseSimctlDevices(output: string): DeviceInfo[] {
  const parsed = JSON.parse(output) as SimctlDevicesJson;
  const devices: DeviceInfo[] = [];

  for (const [runtime, runtimeDevices] of Object.entries(parsed.devices)) {
    for (const device of runtimeDevices) {
      if (device.isAvailable === false) {
        continue;
      }

      devices.push({
        id: device.udid,
        name: device.name,
        platform: 'ios',
        kind: 'simulator',
        state: normalizeSimctlState(device.state),
        osVersion: runtimeToVersion(runtime),
        raw: { runtime, ...device }
      });
    }
  }

  return devices;
}

export function parseXcdeviceDevices(output: string): DeviceInfo[] {
  const parsed = JSON.parse(output) as XcdeviceListJson;

  return parsed
    .filter((device) => device.simulator === false)
    .filter((device) => device.available !== false)
    .filter((device) => device.platform === 'com.apple.platform.iphoneos')
    .filter((device) => typeof device.identifier === 'string' && typeof device.name === 'string')
    .map((device) => ({
      id: device.identifier!,
      name: device.name!,
      platform: 'ios' as const,
      kind: 'real' as const,
      state: 'online' as const,
      osVersion: normalizeAppleDeviceOsVersion(device.operatingSystemVersion),
      model: device.modelName,
      raw: device
    }));
}

export function parseDevicectlDevices(output: string | DevicectlDevicesJson): DeviceInfo[] {
  const parsed = typeof output === 'string' ? JSON.parse(output) as DevicectlDevicesJson : output;

  return (parsed.result?.devices ?? [])
    .filter((device) => device.hardwareProperties?.platform === 'iOS')
    .filter((device) => typeof device.hardwareProperties?.udid === 'string')
    // Newer Xcode lists simulators here too. Older Xcode leaves reality out
    // for real devices, so only an explicit other value rules one out.
    .filter((device) => (device.hardwareProperties?.reality ?? 'physical') === 'physical')
    .map((device) => ({
      id: device.hardwareProperties!.udid!,
      name: device.deviceProperties?.name ?? device.hardwareProperties?.marketingName ?? 'iOS Device',
      platform: 'ios' as const,
      kind: 'real' as const,
      state: normalizeDevicectlDeviceState(device),
      osVersion: device.deviceProperties?.osVersionNumber,
      model: device.hardwareProperties?.marketingName,
      raw: device
    }));
}

/**
 * Drops "real" devices that simctl knows as simulators. devicectl in newer
 * Xcode lists booted simulators too, and listed first they won device
 * selection, so a simulator was driven as a real device over the network.
 */
export function withoutSimulators(realDevices: DeviceInfo[], simulators: DeviceInfo[]): DeviceInfo[] {
  const simulatorIds = new Set(simulators.map((device) => device.id));
  return realDevices.filter((device) => !simulatorIds.has(device.id));
}

function normalizeDevicectlDeviceState(device: DevicectlDeviceJson): DeviceInfo['state'] {
  if (device.connectionProperties?.pairingState && device.connectionProperties.pairingState !== 'paired') {
    return 'unauthorized';
  }

  if (device.deviceProperties?.bootState === 'booted') {
    return 'online';
  }

  if (device.deviceProperties?.bootState === 'shutdown') {
    return 'offline';
  }

  return 'unknown';
}

export function selectDevice(devices: DeviceInfo[], selector: DeviceSelector): DeviceInfo | undefined {
  return devices.find((device) => {
    if (selector.id && selector.id !== device.id) {
      return false;
    }

    if (selector.kind && selector.kind !== device.kind) {
      return false;
    }

    if (selector.name instanceof RegExp && !selector.name.test(device.name)) {
      return false;
    }

    if (typeof selector.name === 'string' && selector.name !== device.name) {
      return false;
    }

    return true;
  });
}

function normalizeSimctlState(state: string): DeviceInfo['state'] {
  if (state === 'Booted') {
    return 'booted';
  }

  if (state === 'Shutdown') {
    return 'shutdown';
  }

  return 'unknown';
}

function runtimeToVersion(runtime: string): string | undefined {
  const match = runtime.match(/SimRuntime\.iOS-(.+)$/);
  return match?.[1]?.replaceAll('-', '.');
}

function normalizeAppleDeviceOsVersion(version: string | undefined): string | undefined {
  return version?.split('(')[0]?.trim() || undefined;
}

/**
 * `simctl listapps` prints an old-style plist, not JSON.
 *
 * Rather than pull in a plist parser for one command, read the two things that
 * matter: the bundle id that opens each block, and the ApplicationType that
 * says whether Apple shipped it. Anything the shape does not match is skipped,
 * so a format change degrades to a short list instead of a crash.
 */
export function parseSimctlAppList(output: string, system: boolean): InstalledApp[] {
  const apps: InstalledApp[] = [];
  const blocks = output.split(/\n(?=\s*"[^"]+"\s*=\s*\{)/);

  for (const block of blocks) {
    const identifier = /"([A-Za-z0-9_.-]+)"\s*=\s*\{/.exec(block)?.[1];
    if (!identifier) {
      continue;
    }

    const type = /ApplicationType\s*=\s*(\w+)/.exec(block)?.[1];
    const isSystem = type === 'System';
    if (isSystem && !system) {
      continue;
    }

    const name = /CFBundleDisplayName\s*=\s*"?([^";\n]+)"?/.exec(block)?.[1]?.trim();
    apps.push({ identifier, ...(name ? { name } : {}), ...(isSystem ? { system: true } : {}) });
  }

  return apps.sort((a, b) => a.identifier.localeCompare(b.identifier));
}
