// Installing, starting and stopping the on-device UIAutomator agent.
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NormalizedCapabilities } from '@astur-mobile/protocol';
import {
  connectNativeAgentClient,
  AsturError,
  delay,
  type NativeAgentClient
} from '@astur-mobile/core';
import { run, runText } from './command.js';

interface AndroidNativeAgentArtifacts {
  appApkPath: string;
  testApkPath: string;
}

export interface AndroidNativeAgentRuntime {
  client: NativeAgentClient;
  hostPort?: number;
  packageName?: string;
  testPackage?: string;
  process?: ChildProcess;
}

/**
 * Agents this process started and has not stopped yet. The instrumentation
 * runs on the device, not here: when the test process dies without closing
 * its session (an uncaught error, process.exit, the terminal closing), the
 * agent keeps running there and keeps answering on its port until the next
 * Astur session clears it. Sessions leave this set when they close.
 */
export const runningAndroidAgents = new Map<AndroidNativeAgentRuntime, { adbPath: string; deviceId: string }>();

let androidAgentExitHandlerInstalled = false;

export function stopOnExit(runtime: AndroidNativeAgentRuntime, adbPath: string, deviceId: string): void {
  runningAndroidAgents.set(runtime, { adbPath, deviceId });
  if (androidAgentExitHandlerInstalled) {
    return;
  }
  androidAgentExitHandlerInstalled = true;

  // Only synchronous work runs on 'exit', hence spawnSync. Closing the
  // terminal sends SIGHUP, which skips 'exit' unless handled, as on iOS.
  process.once('exit', stopAndroidAgentsLeftRunning);
  process.once('SIGHUP', () => {
    stopAndroidAgentsLeftRunning();
    process.exit(129);
  });
}

export function stopAndroidAgentsLeftRunning(): void {
  for (const [runtime, { adbPath, deviceId }] of runningAndroidAgents) {
    runtime.process?.kill('SIGKILL');
    const commands = [
      runtime.testPackage && ['shell', 'am', 'force-stop', runtime.testPackage],
      runtime.packageName && ['shell', 'am', 'force-stop', runtime.packageName],
      runtime.hostPort && ['forward', '--remove', `tcp:${runtime.hostPort}`]
    ].filter((args): args is string[] => Array.isArray(args));
    for (const args of commands) {
      spawnSync(adbPath, ['-s', deviceId, ...args], { stdio: 'ignore', timeout: 3_000 });
    }
  }
  runningAndroidAgents.clear();
}

export function resolveAndroidAgentArtifacts(): AndroidNativeAgentArtifacts | undefined {
  const appApkPath = process.env.ASTUR_ANDROID_AGENT_APK
    ?? resolveFirstExistingAndroidAgentArtifact('astur-android-agent-debug.apk', 'debug');
  const testApkPath = process.env.ASTUR_ANDROID_AGENT_TEST_APK
    ?? resolveFirstExistingAndroidAgentArtifact('astur-android-agent-debug-androidTest.apk', 'androidTest/debug');

  if (!existsSync(appApkPath) || !existsSync(testApkPath)) {
    return undefined;
  }

  return {
    appApkPath,
    testApkPath
  };
}

function resolveFirstExistingAndroidAgentArtifact(fileName: string, variantPath: string): string {
  const androidPackageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const candidates = [
    join(androidPackageRoot, 'assets', 'agent', fileName),
    resolveDefaultAndroidAgentArtifact(fileName, variantPath)
  ];

  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

function resolveDefaultAndroidAgentArtifact(fileName: string, variantPath: string): string {
  const androidPackageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  return join(androidPackageRoot, '..', 'android-agent', 'build', 'outputs', 'apk', variantPath, fileName);
}

/**
 * Removes forwards left behind by sessions that never reached their cleanup
 * (crashed CLI, killed process). Only forwards for THIS device that target the
 * agent's device port are touched, so concurrent sessions on other devices are
 * unaffected.
 */
export async function removeStaleAgentForwards(adbPath: string, deviceId: string, devicePort: number): Promise<void> {
  try {
    const output = await runText(adbPath, ['forward', '--list']);
    const target = `tcp:${devicePort}`;

    await Promise.all(output.split('\n').map(async (line) => {
      const [serial, hostSpec, deviceSpec] = line.trim().split(/\s+/);
      if (serial === deviceId && deviceSpec === target && hostSpec?.startsWith('tcp:')) {
        await run(adbPath, ['-s', deviceId, 'forward', '--remove', hostSpec]).catch(() => undefined);
      }
    }));
  } catch {
    // Listing forwards is best-effort cleanup; never block session start on it.
  }
}

export function resolveAndroidAgentRuntimeConfig(): {
  devicePort: number;
  hostPort?: number;
  packageName: string;
  testPackage: string;
  runnerClass: string;
} {
  return {
    devicePort: parseOptionalPort(process.env.ASTUR_ANDROID_AGENT_DEVICE_PORT) ?? 8729,
    hostPort: parseOptionalPort(process.env.ASTUR_ANDROID_AGENT_HOST_PORT),
    packageName: process.env.ASTUR_ANDROID_AGENT_PACKAGE ?? 'dev.astur.agent',
    testPackage: process.env.ASTUR_ANDROID_AGENT_TEST_PACKAGE ?? 'dev.astur.agent.test',
    runnerClass: process.env.ASTUR_ANDROID_AGENT_RUNNER ?? 'dev.astur.agent.AsturInstrumentationRunner'
  };
}

export async function shouldInstallAndroidAgent(
  adb: (args: readonly string[]) => Promise<{ stdout: Buffer }>,
  config: ReturnType<typeof resolveAndroidAgentRuntimeConfig>,
  artifacts: AndroidNativeAgentArtifacts
): Promise<boolean> {
  if (isTruthy(process.env.ASTUR_ANDROID_AGENT_FORCE_INSTALL)) {
    return true;
  }

  const adbText = (args: readonly string[]) => adb(args).then((result) => result.stdout.toString('utf8'));
  const [appCurrent, testCurrent] = await Promise.all([
    installedApkMatches(adbText, config.packageName, artifacts.appApkPath),
    installedApkMatches(adbText, config.testPackage, artifacts.testApkPath)
  ]);

  // The two APKs are one agent. An agent kept from an older release would
  // still speak that release's protocol, and its security with it.
  return appCurrent !== true || testCurrent !== true;
}

/**
 * Whether the device's copy of `packageName` is byte for byte the APK at
 * `apkPath`.
 *
 * `adb install` keeps the APK as given, so the installed base.apk hashes to the
 * local file (verified on an API 35 emulator). versionCode cannot stand in for
 * this: two local builds routinely share one. `undefined` means it could not
 * be established, for a split install or a device without sha256sum, and the
 * caller must reinstall rather than assume a match.
 */
export async function installedApkMatches(
  adbText: (args: readonly string[]) => Promise<string>,
  packageName: string,
  apkPath: string
): Promise<boolean | undefined> {
  if (!apkPath.toLowerCase().endsWith('.apk')) {
    return undefined;
  }

  const installed = (await adbText(['shell', 'pm', 'path', packageName]).catch(() => ''))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('package:'))
    .map((line) => line.slice('package:'.length));

  if (installed.length === 0) {
    return false;
  }

  // The path is handed to the device shell, so accept only what pm prints.
  if (installed.length > 1 || !/^\/[\w.~=+/-]+$/.test(installed[0])) {
    return undefined;
  }

  const [local, remote] = await Promise.all([
    sha256File(apkPath).catch(() => undefined),
    adbText(['shell', 'sha256sum', installed[0]])
      .then((output) => output.trim().split(/\s+/)[0])
      .catch(() => undefined)
  ]);

  if (!local || !remote || !/^[0-9a-f]{64}$/.test(remote)) {
    return undefined;
  }

  return local === remote;
}

const localApkHashes = new Map<string, { version: string; hash: Promise<string> }>();

/** SHA-256 of a local file, remembered until the file changes. */
async function sha256File(path: string): Promise<string> {
  const info = await stat(path);
  const version = `${info.size}:${info.mtimeMs}`;
  const cached = localApkHashes.get(path);
  if (cached?.version === version) {
    return cached.hash;
  }

  const hash = new Promise<string>((resolve, reject) => {
    const digest = createHash('sha256');
    createReadStream(path)
      .on('error', reject)
      .on('data', (chunk) => digest.update(chunk))
      .on('end', () => resolve(digest.digest('hex')));
  });
  localApkHashes.set(path, { version, hash });
  hash.catch(() => localApkHashes.delete(path));
  return hash;
}

function isTruthy(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true' || value?.toLowerCase() === 'yes';
}

function parseOptionalPort(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }

  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new AsturError('ANDROID_AGENT_PORT_INVALID', `Invalid Android agent port: ${value}`);
  }

  return port;
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (!address || typeof address === 'string') {
          reject(new AsturError('ANDROID_AGENT_PORT_UNAVAILABLE', 'Failed to allocate a host port for the Android agent.'));
          return;
        }

        resolve(address.port);
      });
    });
  });
}

export async function waitForAndroidAgent(
  endpoint: string,
  capabilities: NormalizedCapabilities,
  token: string
): Promise<NativeAgentClient> {
  const deadline = Date.now() + capabilities.agent.launchTimeout;
  let lastError: unknown;

  while (Date.now() <= deadline) {
    try {
      const remaining = Math.max(100, deadline - Date.now());
      return await connectNativeAgentClient({
        endpoint,
        platform: 'android',
        handshakeTimeout: Math.min(1_000, remaining),
        commandTimeout: capabilities.agent.commandTimeout,
        token
      });
    } catch (error) {
      lastError = error;
      await delay(250);
    }
  }

  throw new AsturError(
    'ANDROID_AGENT_CONNECT_FAILED',
    `Timed out waiting for Android native agent at ${endpoint}.`,
    {
      endpoint,
      timeout: capabilities.agent.launchTimeout,
      cause: lastError
    }
  );
}
