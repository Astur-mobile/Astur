// Building and signing the XCUITest agent, where its builds live, and the
// settings it starts with.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeviceInfo } from '@astur-mobile/protocol';
import { AsturError } from '@astur-mobile/core';

export function resolveIosAgentRuntimeConfig(): {
  projectPath: string;
  scheme: string;
  hostPort?: number;
  derivedDataPath?: string;
  bridgeHost?: string;
  bridgeBindHost?: string;
  developmentTeam?: string;
  codeSignIdentity?: string;
  allowProvisioningUpdates?: boolean;
} {
  return {
    projectPath: process.env.ASTUR_IOS_AGENT_PROJECT ?? resolveDefaultIosAgentProject(),
    scheme: process.env.ASTUR_IOS_AGENT_SCHEME ?? 'AsturIOSAgent',
    hostPort: parseOptionalPort(process.env.ASTUR_IOS_AGENT_PORT),
    derivedDataPath: process.env.ASTUR_IOS_AGENT_DERIVED_DATA,
    bridgeHost: process.env.ASTUR_IOS_AGENT_HOST,
    bridgeBindHost: process.env.ASTUR_IOS_AGENT_BIND_HOST,
    developmentTeam: process.env.ASTUR_IOS_DEVELOPMENT_TEAM,
    codeSignIdentity: process.env.ASTUR_IOS_CODE_SIGN_IDENTITY,
    allowProvisioningUpdates: process.env.ASTUR_IOS_ALLOW_PROVISIONING_UPDATES === '0' ? false : undefined
  };
}

export function redact(text: string, secret: string): string {
  return text.split(secret).join('[redacted]');
}

export function resolveIosAgentBridgeHosts(
  device: DeviceInfo,
  config: ReturnType<typeof resolveIosAgentRuntimeConfig>
): { bindHost: string; advertisedHost: string } {
  if (device.kind !== 'real') {
    return {
      bindHost: config.bridgeBindHost ?? '127.0.0.1',
      advertisedHost: config.bridgeHost ?? '127.0.0.1'
    };
  }

  const advertisedHost = normalizeBridgeHost(config.bridgeHost)
    ?? firstUsableCoreDeviceHostAddress()
    ?? firstUsableHostAddress();
  if (!advertisedHost) {
    throw new AsturError(
      'IOS_AGENT_HOST_REQUIRED',
      'Real iOS device automation needs a host address the device can reach for the XCUITest bridge. Set ASTUR_IOS_AGENT_HOST to your Mac IP address.'
    );
  }

  return {
    bindHost: normalizeBridgeHost(config.bridgeBindHost) ?? (advertisedHost.includes(':') ? '::' : '0.0.0.0'),
    advertisedHost
  };
}

export function xcodebuildRealDeviceSigningArgs(
  device: DeviceInfo,
  config: ReturnType<typeof resolveIosAgentRuntimeConfig>
): string[] {
  if (device.kind !== 'real') {
    return [];
  }

  const args = [
    '-allowProvisioningDeviceRegistration',
    'CODE_SIGNING_ALLOWED=YES',
    'CODE_SIGNING_REQUIRED=YES',
    'CODE_SIGN_STYLE=Automatic'
  ];

  if (config.allowProvisioningUpdates !== false) {
    args.unshift('-allowProvisioningUpdates');
  }

  const developmentTeam = config.developmentTeam ?? inferIosDevelopmentTeam(config.projectPath);
  if (developmentTeam) {
    args.push(`DEVELOPMENT_TEAM=${developmentTeam}`);
  }

  if (config.codeSignIdentity) {
    args.push(`CODE_SIGN_IDENTITY=${config.codeSignIdentity}`);
  }

  return args;
}

export function isIosDevelopmentTeamMissing(output: string | undefined): boolean {
  if (!output) {
    return false;
  }

  return output.includes('requires a development team') || output.includes('requires a provisioning profile');
}

export function isIosKeychainOrSigningPrompt(output: string | undefined): boolean {
  if (!output) {
    return false;
  }

  return /Password:|User interaction is not allowed|errSecInteractionNotAllowed|No signing certificate/i.test(output);
}

export function isIosAppSignatureNotTrusted(output: string | undefined): boolean {
  if (!output) {
    return false;
  }

  return /invalid code signature|inadequate entitlements|profile has not been explicitly trusted|not been explicitly trusted by the user|Unable to launch .* because it has an invalid/i.test(output);
}

export function isIosAppInstallSignatureInvalid(error: unknown): boolean {
  const output = commandErrorOutput(error);
  if (!output) {
    return false;
  }

  return /integrity could not be verified|ApplicationVerificationFailed|Failed to install embedded profile|provisioning profile has expired|0xe8008011|embedded profile.*expired/i.test(output);
}

export function commandErrorOutput(error: unknown): string {
  if (error instanceof AsturError) {
    const details = isRecord(error.details) ? error.details : undefined;
    const stdout = typeof details?.stdout === 'string' ? details.stdout : '';
    const stderr = typeof details?.stderr === 'string' ? details.stderr : '';
    return [error.message, stderr, stdout].filter(Boolean).join('\n').trim();
  }

  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const developmentTeamCache = new Map<string, string | undefined>();

export function inferIosDevelopmentTeam(projectPath: string): string | undefined {
  const pbxprojPath = join(projectPath, 'project.pbxproj');
  if (developmentTeamCache.has(pbxprojPath)) {
    return developmentTeamCache.get(pbxprojPath);
  }

  let result: string | undefined;
  try {
    const project = readFileSync(pbxprojPath, 'utf8');
    for (const match of project.matchAll(/DEVELOPMENT_TEAM = "?([A-Z0-9]+)"?;/g)) {
      const value = match[1]?.trim();
      if (value) {
        result = value;
        break;
      }
    }
  } catch {
    result = undefined;
  }

  developmentTeamCache.set(pbxprojPath, result);
  return result;
}

function firstUsableHostAddress(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        return address.address;
      }
    }
  }

  return undefined;
}

function firstUsableCoreDeviceHostAddress(): string | undefined {
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    if (!name.startsWith('utun')) {
      continue;
    }

    for (const address of addresses ?? []) {
      if (address.family === 'IPv6' && !address.internal && address.address.toLowerCase().startsWith('fd')) {
        return address.address;
      }
    }
  }

  return undefined;
}

function normalizeBridgeHost(host: string | undefined): string | undefined {
  if (!host) {
    return undefined;
  }

  return host.trim().replace(/^\[(.*)\]$/, '$1') || undefined;
}

export function resolveDefaultIosAgentProject(): string {
  const iosPackageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const sourceProject = join(iosPackageRoot, '..', '..', 'agents', 'ios-xctest-agent', 'AsturIOSAgent.xcodeproj');
  if (existsSync(join(sourceProject, 'project.pbxproj'))) {
    return sourceProject;
  }

  const packagedProject = join(
    iosPackageRoot,
    'assets',
    'ios-xctest-agent',
    'AsturIOSAgent.xcodeproj'
  );

  if (existsSync(join(packagedProject, 'project.pbxproj'))) {
    return packagedProject;
  }

  return sourceProject;
}

/**
 * Names the DerivedData directory a build of the agent goes into, from the
 * content of its sources. Timestamps would not do: npm gives every file in a
 * package the same one, so an upgrade with a fixed agent looked unchanged.
 */
export function iosAgentSourceStamp(projectPath: string): string {
  const projectRoot = dirname(projectPath);
  const hash = createHash('sha256');
  for (const source of IOS_AGENT_SOURCES) {
    hash.update(`${source}\0`);
    try {
      hash.update(readFileSync(join(projectRoot, source)));
    } catch {
      hash.update('missing');
    }
    hash.update('\0');
  }

  return hash.digest('hex').slice(0, 16);
}

/**
 * What the bundled agent is told when it starts, both as build settings
 * (they end up in its Info.plist) and as environment variables.
 */
export function bundledAgentBuildSettings(options: {
  projectPath: string;
  bundleId: string;
  bridgeUrl: string;
  bridgeToken: string;
}): Record<string, string> {
  return {
    ASTUR_AUT_BUNDLE_ID: options.bundleId,
    ASTUR_AUT_LAUNCH: '1',
    ASTUR_IOS_AGENT_BRIDGE_URL: options.bridgeUrl,
    ASTUR_IOS_AGENT_BRIDGE_TOKEN: options.bridgeToken,
    // The agent reports this as its build: the sources it was compiled from.
    ASTUR_AGENT_BUILD: iosAgentSourceStamp(options.projectPath).slice(0, 12)
  };
}

const IOS_AGENT_SOURCES = [
  'AsturAgent.swift',
  'AsturAgentBridgeClient.swift',
  'AsturAgentServer.swift',
  'AsturAgentUITests.swift',
  'AsturGeometry.swift',
  'AsturIOSAgent.xcodeproj/project.pbxproj'
];

export function pathSafeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-');
}

export function iosAgentDerivedDataRoot(): string {
  return join(tmpdir(), 'astur-ios-agent-derived-data');
}

/**
 * Removes the managed XCUITest agent DerivedData directories left behind by
 * previous agent source versions for a device, keeping only the current build
 * (`keepPath`). Without this, every change to the bundled Swift agent — and each
 * source-stamp it produces — leaves a full Xcode build behind, and they
 * accumulate until the disk fills. Other devices' builds are left untouched.
 * Best-effort: never throws.
 */
export async function pruneStaleIosAgentDerivedData(
  deviceId: string,
  keepPath: string,
  root: string = iosAgentDerivedDataRoot()
): Promise<void> {
  const prefix = `${pathSafeName(deviceId)}-`;

  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return;
  }

  await Promise.all(entries.map(async (entry) => {
    if (!entry.startsWith(prefix) || join(root, entry) === keepPath) {
      return;
    }

    await rm(join(root, entry), { recursive: true, force: true }).catch(() => undefined);
  }));
}

function parseOptionalPort(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }

  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new AsturError('IOS_AGENT_PORT_INVALID', `Invalid iOS agent port: ${value}`);
  }

  return port;
}

export function parsePositiveInteger(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}
