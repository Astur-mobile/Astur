import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { type ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';
import type {
  AppUnderTest,
  DeviceInfo,
  DeviceSelector,
  DoctorCheck,
  NormalizedCapabilities
} from '@astur-mobile/protocol';
import {
  connectNativeAgentClient,
  AsturError,
  delay,
  type PlatformDriver,
  type PlatformSession
} from '@astur-mobile/core';
import {
  run,
  runText,
  spawnCommand,
  spawnDetached
} from './command.js';
import { FlutterProcess } from './flutter/process.js';
import { isFlutterApk } from './flutter/detect.js';
import {
  firstLine,
  parseAdbDevices,
  AndroidApkMetadata,
  parseAaptBadging
} from './adbOutput.js';
import { AndroidSession, FlutterRuntime } from './session.js';
import {
  AndroidNativeAgentRuntime,
  resolveAndroidAgentArtifacts,
  resolveAndroidAgentRuntimeConfig,
  findFreePort,
  removeStaleAgentForwards,
  shouldInstallAndroidAgent,
  waitForAndroidAgent,
  stopOnExit,
  stopAndroidAgentsLeftRunning
} from './agentRuntime.js';
import { allowsLegacyFallback, warnAndroidAgentFallback } from './agentFailures.js';
export {
  parseAdbDevices,
  parseAaptBadging,
  parseAndroidKeyboardState,
  parseAndroidPackageList,
  parseAndroidForegroundApp,
  parseAndroidLockState,
  parseAndroidWebViewSockets,
  parseAndroidLs,
  quoteAndroidInputText,
  normalizeAndroidKey
} from './adbOutput.js';
export type {
  AndroidApkMetadata
} from './adbOutput.js';
export {
  isBrowserSocket,
  orderSocketsForTarget
} from './webview.js';

export interface AndroidDriverOptions {
  adbPath?: string;
  emulatorPath?: string;
  aaptPath?: string;
}

export function createAndroidDriver(options: AndroidDriverOptions = {}): AndroidDriver {
  return new AndroidDriver(options);
}

export class AndroidDriver implements PlatformDriver {
  readonly platform = 'android' as const;
  private readonly adbPath: string;
  private readonly emulatorPath: string;
  private readonly aaptPath?: string;

  constructor(options: AndroidDriverOptions = {}) {
    this.adbPath = options.adbPath ?? process.env.ASTUR_ADB ?? 'adb';
    this.emulatorPath = options.emulatorPath ?? process.env.ASTUR_EMULATOR ?? resolveEmulatorPath();
    this.aaptPath = options.aaptPath ?? process.env.ASTUR_AAPT;
  }

  async doctor(): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];

    try {
      const version = await runText(this.adbPath, ['version']);
      checks.push({
        id: 'android.adb',
        label: 'ADB',
        status: 'pass',
        message: firstLine(version)
      });
    } catch (error) {
      checks.push({
        id: 'android.adb',
        label: 'ADB',
        status: 'fail',
        message: error instanceof Error ? error.message : String(error),
        fix: 'Install Android SDK platform-tools and ensure adb is on PATH.'
      });
    }

    const sdkRoot = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
    checks.push({
      id: 'android.sdk',
      label: 'Android SDK',
      status: sdkRoot ? 'pass' : 'warn',
      message: sdkRoot ? sdkRoot : 'ANDROID_HOME or ANDROID_SDK_ROOT is not set.',
      fix: sdkRoot ? undefined : 'Set ANDROID_HOME or ANDROID_SDK_ROOT to your Android SDK path.'
    });

    try {
      const avds = await this.listAvds();
      checks.push({
        id: 'android.avds',
        label: 'Android AVDs',
        status: avds.length ? 'pass' : 'warn',
        message: avds.length ? `${avds.length} AVD(s) available: ${avds.join(', ')}` : 'No Android AVDs detected.',
        fix: avds.length ? undefined : 'Create an emulator from Android Studio Device Manager.'
      });
    } catch (error) {
      checks.push({
        id: 'android.avds',
        label: 'Android AVDs',
        status: 'warn',
        message: error instanceof Error ? error.message : String(error),
        fix: 'Ensure the Android emulator binary is on PATH.'
      });
    }

    // Browser-target readiness. Only meaningful with a device attached, and a
    // missing browser is a warning rather than a failure: most suites drive an
    // app and never touch it.
    try {
      const devices = await this.listDevices();
      const online = devices.find((device) => device.state === 'online');
      if (online) {
        const installed = await runText(this.adbPath, ['-s', online.id, 'shell', 'pm', 'list', 'packages', 'com.android.chrome'])
          .then((output) => output.includes('package:com.android.chrome'))
          .catch(() => false);

        checks.push({
          id: 'android.browser',
          label: 'Android browser target',
          status: installed ? 'pass' : 'warn',
          message: installed
            ? 'com.android.chrome is installed and can be driven with device.browser.'
            : 'Chrome is not installed, so device.browser has no target on this device.',
          fix: installed
            ? undefined
            : 'Use a system image that bundles Chrome, or install it, to test mobile web pages.'
        });
      }
    } catch {
      // Device listing already reports its own failure below; do not double-report.
    }

    try {
      const devices = await this.listDevices();
      checks.push({
        id: 'android.devices',
        label: 'Android devices',
        status: devices.some((device) => device.state === 'online') ? 'pass' : 'warn',
        message: devices.length ? `${devices.length} device(s) detected.` : 'No Android devices detected.',
        fix: devices.length ? undefined : 'Start an emulator or connect a device with USB debugging enabled.'
      });
    } catch (error) {
      checks.push({
        id: 'android.devices',
        label: 'Android devices',
        status: 'fail',
        message: error instanceof Error ? error.message : String(error)
      });
    }

    return checks;
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const output = await runText(this.adbPath, ['devices', '-l']);
    return parseAdbDevices(output);
  }

  /** The online device `selector` names, found without opening a session on it. */
  async findDevice(selector: DeviceSelector): Promise<DeviceInfo | undefined> {
    return this.selectOnlineDevice(await this.listDevices(), selector);
  }

  /**
   * The first online device that `selector` names. `adb devices` does not say
   * which AVD an emulator runs, so an AVD selector asks each emulator; without
   * that, `avd: 'Pixel_9'` would take whichever emulator happened to be up.
   */
  private async selectOnlineDevice(devices: DeviceInfo[], selector: DeviceSelector): Promise<DeviceInfo | undefined> {
    const candidates = devices.filter((device) => matchesDeviceSelector(device, selector));
    if (!selector.avd) {
      return candidates[0];
    }

    for (const device of candidates) {
      if (device.kind === 'emulator' && await this.emulatorAvdName(device.id) === selector.avd) {
        return device;
      }
    }

    return undefined;
  }

  private async emulatorAvdName(serial: string): Promise<string | undefined> {
    // The emulator console answers on every API level; the property is the
    // fallback for an emulator whose console is unreachable.
    const fromConsole = await runText(this.adbPath, ['-s', serial, 'emu', 'avd', 'name'])
      .then((output) => output.split(/\r?\n/)[0]?.trim())
      .catch(() => undefined);
    if (fromConsole && fromConsole !== 'OK') {
      return fromConsole;
    }

    const fromProperty = await runText(this.adbPath, ['-s', serial, 'shell', 'getprop', 'ro.boot.qemu.avd_name'])
      .then((output) => output.trim())
      .catch(() => undefined);
    return fromProperty || undefined;
  }

  async listAvds(): Promise<string[]> {
    const output = await runText(this.emulatorPath, ['-list-avds']);
    return output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }

  async createSession(capabilities: NormalizedCapabilities): Promise<PlatformSession> {
    const resolvedCapabilities = await this.resolveCapabilities(capabilities);
    if (resolvedCapabilities.device.cloud) {
      throw new AsturError(
        'CLOUD_PROVIDER_NOT_IMPLEMENTED',
        'Cloud devices (device.cloud) are not supported yet. Use a local Android emulator or a real device.',
        { cloud: resolvedCapabilities.device.cloud }
      );
    }

    let devices = await this.listDevices();
    let device = await this.selectOnlineDevice(devices, resolvedCapabilities.device);

    if (!device && shouldAutoBoot(resolvedCapabilities.device)) {
      await this.bootConfiguredEmulator(resolvedCapabilities.device);
      devices = await this.listDevices();
      device = await this.selectOnlineDevice(devices, resolvedCapabilities.device);
    }

    if (!device) {
      const selector = resolvedCapabilities.device;
      const pinnedEmulator = selector.kind === 'emulator' || Boolean(selector.id?.startsWith('emulator-'));
      const hint = pinnedEmulator && !selector.avd
        ? ' To let Astur boot it automatically when it is offline, also set device.avd (and optionally autoBoot: true) — an emulator cannot be started from its id alone.'
        : '';

      throw new AsturError('DEVICE_NOT_FOUND', `No matching Android device is online.${hint}`, {
        selector,
        devices
      });
    }

    const flutter = await this.resolveFlutterRuntime(resolvedCapabilities, device);
    // Keep the Dart VM service as Flutter's semantic-tree driver, but also
    // connect the native agent. by.native() deliberately bypasses Flutter's
    // widget protocol and must resolve through UiAutomator; the agent is also
    // how tests reach system/native UI that sits outside the Flutter tree.
    const nativeAgent = await this.resolveNativeAgent(resolvedCapabilities, device);

    return new AndroidSession(this.adbPath, device, resolvedCapabilities, nativeAgent, flutter);
  }

  private async resolveFlutterRuntime(
    capabilities: NormalizedCapabilities,
    device: DeviceInfo
  ): Promise<FlutterRuntime | undefined> {
    const rawAppPath = capabilities.app?.path;
    if (!rawAppPath || !(await isFlutterApk(rawAppPath))) {
      return undefined;
    }
    // `flutter run` is spawned with cwd = the Flutter project dir, so a relative
    // --app would be resolved against the wrong directory. Pin it to an absolute
    // path (relative to the caller's cwd, which is where isFlutterApk just read it).
    const appPath = resolve(rawAppPath);

    const rawProjectPath = process.env.ASTUR_FLUTTER_PROJECT;
    if (!rawProjectPath) {
      throw new AsturError(
        'FLUTTER_PROJECT_REQUIRED',
        'Detected a Flutter Android app, which Astur drives through the Dart VM service. Set ASTUR_FLUTTER_PROJECT to the Flutter app source directory so Astur can launch it with the Dart compiler attached. (Flutter does not expose its widget tree to UIAutomator, so the native-agent path cannot see it.)',
        { appPath }
      );
    }

    // Resolve to an absolute path (relative values are resolved against the
    // caller's cwd, not wherever `flutter run` is later spawned) and verify it
    // exists, so a mistyped or missing source dir fails clearly here rather than
    // as an opaque `flutter run` error.
    const projectPath = resolve(rawProjectPath);
    if (!existsSync(join(projectPath, 'pubspec.yaml'))) {
      throw new AsturError(
        'FLUTTER_PROJECT_NOT_FOUND',
        `ASTUR_FLUTTER_PROJECT does not point at a Flutter app source directory (no pubspec.yaml at ${projectPath}). Set it to the Flutter project root.`,
        { projectPath, rawProjectPath }
      );
    }

    const process_ = new FlutterProcess({
      projectPath,
      apkPath: appPath,
      deviceId: device.id,
      flutterPath: process.env.ASTUR_FLUTTER_PATH
    });
    return { process: process_, started: false };
  }

  private async resolveNativeAgent(
    capabilities: NormalizedCapabilities,
    device: DeviceInfo
  ): Promise<AndroidNativeAgentRuntime | undefined> {
    if (capabilities.agent.mode === 'off') {
      return undefined;
    }

    const endpoint = capabilities.agent.endpoint ?? process.env.ASTUR_ANDROID_AGENT_ENDPOINT;
    if (!endpoint) {
      const hasBundledAgentArtifacts = capabilities.agent.install && Boolean(resolveAndroidAgentArtifacts());
      const runtime = await this.tryBootstrapBundledNativeAgent(capabilities, device);
      if (runtime) {
        return runtime;
      }

      if (capabilities.agent.mode === 'required' || !allowsLegacyFallback(capabilities, 'failure')) {
        throw new AsturError(
          'ANDROID_AGENT_ENDPOINT_REQUIRED',
          'Android native-agent mode is required, but no endpoint or built Android agent APKs were available. Set use.astur.agent.endpoint, ASTUR_ANDROID_AGENT_ENDPOINT, or build packages/android-agent.'
        );
      }

      if (!hasBundledAgentArtifacts) {
        warnAndroidAgentFallback(
          'Android native agent is not configured and built agent APKs were not found. Using legacy ADB/XML interaction path.'
        );
      }
      return undefined;
    }

    try {
      // An agent someone else started carries the token they gave it.
      const client = await connectNativeAgentClient({
        endpoint,
        platform: 'android',
        handshakeTimeout: capabilities.agent.launchTimeout,
        commandTimeout: capabilities.agent.commandTimeout,
        token: process.env.ASTUR_ANDROID_AGENT_TOKEN
      });

      return { client };
    } catch (error) {
      if (capabilities.agent.mode === 'required' || !allowsLegacyFallback(capabilities, 'failure')) {
        throw new AsturError(
          'ANDROID_AGENT_CONNECT_FAILED',
          `Failed to connect to Android native agent at ${endpoint}.`,
          {
            endpoint,
            cause: error
          }
        );
      }

      warnAndroidAgentFallback(
        `Failed to connect to Android native agent at ${endpoint}. Using legacy ADB/XML interaction path.`
      );
      return undefined;
    }
  }

  private async tryBootstrapBundledNativeAgent(
    capabilities: NormalizedCapabilities,
    device: DeviceInfo
  ): Promise<AndroidNativeAgentRuntime | undefined> {
    if (!capabilities.agent.install) {
      return undefined;
    }

    const artifacts = resolveAndroidAgentArtifacts();
    if (!artifacts) {
      return undefined;
    }

    const config = resolveAndroidAgentRuntimeConfig();
    const hostPort = config.hostPort ?? await findFreePort();
    const endpoint = `http://127.0.0.1:${hostPort}`;
    // Any app on the device can reach the agent's loopback port, so the port
    // alone proves nothing. A fresh secret per session is what the agent checks.
    const token = randomBytes(32).toString('base64url');
    const adb = (args: readonly string[]) => run(this.adbPath, ['-s', device.id, ...args]);
    let agentProcess: ChildProcess | undefined;

    try {
      // A previous session that died without cleanup (crashed or killed CLI)
      // can leave its instrumentation alive on-device. That zombie holds
      // Android's single UiAutomation slot, which makes the fresh
      // instrumentation below crash with "UiAutomation already registered"
      // AND blocks the legacy `uiautomator dump` fallback — the inspector then
      // flaps "UI tree unavailable" until the zombie dies. Clear it, and any
      // stale port-forwards previous sessions leaked, before starting.
      await adb(['shell', 'am', 'force-stop', config.testPackage]).catch(() => undefined);
      await adb(['shell', 'am', 'force-stop', config.packageName]).catch(() => undefined);
      await removeStaleAgentForwards(this.adbPath, device.id, config.devicePort);

      if (await shouldInstallAndroidAgent(adb, config, artifacts)) {
        await adb(['install', '-r', artifacts.appApkPath]);
        await adb(['install', '-r', artifacts.testApkPath]);
      }

      await adb(['forward', `tcp:${hostPort}`, `tcp:${config.devicePort}`]);

      agentProcess = spawnCommand(this.adbPath, [
        '-s',
        device.id,
        'shell',
        'am',
        'instrument',
        '-w',
        '-e',
        'asturPort',
        String(config.devicePort),
        '-e',
        'asturToken',
        token,
        `${config.testPackage}/${config.runnerClass}`
      ]);
      // Without a listener a failed spawn crashes the process, and Node prints
      // the spawn arguments, token included, with it.
      agentProcess.on('error', () => undefined);

      const client = await waitForAndroidAgent(endpoint, capabilities, token);

      const runtime: AndroidNativeAgentRuntime = {
        client,
        hostPort,
        packageName: config.packageName,
        testPackage: config.testPackage,
        process: agentProcess
      };
      stopOnExit(runtime, this.adbPath, device.id);
      return runtime;
    } catch (error) {
      agentProcess?.kill('SIGINT');
      await adb(['forward', '--remove', `tcp:${hostPort}`]).catch(() => undefined);

      if (capabilities.agent.mode === 'required' || !allowsLegacyFallback(capabilities, 'failure')) {
        throw new AsturError(
          'ANDROID_AGENT_START_FAILED',
          'Failed to install or start the Android native agent.',
          {
            device,
            artifacts,
            endpoint,
            cause: error
          }
        );
      }

      warnAndroidAgentFallback(
        'Failed to bootstrap the built Android native agent. Using legacy ADB/XML interaction path.'
      );
      return undefined;
    }
  }

  private async resolveCapabilities(capabilities: NormalizedCapabilities): Promise<NormalizedCapabilities> {
    return {
      ...capabilities,
      app: await this.resolveApp(capabilities.app)
    };
  }

  private async resolveApp(app: AppUnderTest | undefined): Promise<AppUnderTest | undefined> {
    if (!app?.path || (app.packageName && app.activity)) {
      return app;
    }

    const metadata = await this.readApkMetadata(app.path);

    return {
      ...app,
      packageName: app.packageName ?? metadata.packageName,
      activity: app.activity ?? metadata.launchActivity
    };
  }

  private async readApkMetadata(path: string): Promise<AndroidApkMetadata> {
    const aaptPath = this.aaptPath ?? resolveAaptPath();
    if (!aaptPath) {
      throw new AsturError(
        'AAPT_NOT_FOUND',
        'Cannot infer Android package metadata because aapt was not found. Set ASTUR_AAPT or provide app.packageName in config.'
      );
    }

    const output = await runText(aaptPath, ['dump', 'badging', path]);
    return parseAaptBadging(output);
  }

  private async bootConfiguredEmulator(selector: DeviceSelector): Promise<void> {
    if (!selector.avd) {
      return;
    }

    const args = [
      '-avd',
      selector.avd,
      '-no-snapshot-save',
      '-no-audio',
      '-no-boot-anim'
    ];

    if (selector.headless !== false) {
      args.push('-no-window');
    }

    if (selector.wipeData) {
      args.push('-wipe-data');
    }

    args.push(...(selector.emulatorArgs ?? []));

    const child = spawnDetached(this.emulatorPath, args);
    let launchError: AsturError | undefined;
    child.once('error', (error: Error) => {
      launchError = new AsturError(
        'EMULATOR_LAUNCH_FAILED',
        `Could not launch the Android emulator "${this.emulatorPath}": ${error.message}. Install the Android SDK emulator and make sure it is on PATH, or set ASTUR_EMULATOR / ANDROID_HOME.`,
        { avd: selector.avd, emulatorPath: this.emulatorPath }
      );
    });
    child.once('exit', (code, signal) => {
      if (code != null && code !== 0) {
        launchError = new AsturError(
          'EMULATOR_LAUNCH_FAILED',
          `The Android emulator for AVD "${selector.avd}" exited (code ${code}) before finishing boot. The AVD name may be wrong, or an instance of it may already be running.`,
          { avd: selector.avd, code, signal }
        );
      }
    });

    await this.waitForBoot(selector, () => launchError);
  }

  private async waitForBoot(selector: DeviceSelector, getLaunchError?: () => AsturError | undefined): Promise<void> {
    const timeout = selector.bootTimeout ?? 120_000;
    const startedAt = Date.now();
    let lastDevices: DeviceInfo[] = [];

    while (Date.now() - startedAt <= timeout) {
      const launchError = getLaunchError?.();
      if (launchError) {
        throw launchError;
      }

      lastDevices = await this.listDevices().catch(() => []);
      const device = await this.selectOnlineDevice(lastDevices, { ...selector, kind: 'emulator' });

      if (device) {
        const bootCompleted = await runText(this.adbPath, ['-s', device.id, 'shell', 'getprop', 'sys.boot_completed'])
          .then((value) => value.trim() === '1')
          .catch(() => false);

        if (bootCompleted) {
          return;
        }
      }

      await delay(1_000);
    }

    throw new AsturError('EMULATOR_BOOT_TIMEOUT', `Timed out waiting for Android AVD ${selector.avd} to boot.`, {
      selector,
      devices: lastDevices
    });
  }
}

function matchesDeviceSelector(device: DeviceInfo, selector: DeviceSelector): boolean {
  if (device.state !== 'online') {
    return false;
  }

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
}

function shouldAutoBoot(selector: DeviceSelector): boolean {
  return Boolean(selector.avd && selector.autoBoot !== false);
}

function resolveEmulatorPath(): string {
  const executable = process.platform === 'win32' ? 'emulator.exe' : 'emulator';
  const sdkRoot = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;

  if (sdkRoot) {
    const candidate = join(sdkRoot, 'emulator', executable);
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  // Fall back to PATH lookup so an explicitly-configured emulator still works.
  return executable;
}

function resolveAaptPath(): string | undefined {
  const executable = process.platform === 'win32' ? 'aapt.exe' : 'aapt';
  const sdkRoot = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;

  if (!sdkRoot) {
    return undefined;
  }

  const buildToolsPath = join(sdkRoot, 'build-tools');
  if (!existsSync(buildToolsPath)) {
    return undefined;
  }

  const versions = readdirSync(buildToolsPath).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const version of versions) {
    const candidate = join(buildToolsPath, version, executable);
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

/** Internals exercised directly by the unit tests. Not part of the public API. */
export const __testing = {
  stopAndroidAgentsLeftRunning
};
