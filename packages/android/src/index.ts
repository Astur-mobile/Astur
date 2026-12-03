import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { get as httpGet, request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AppResetOptions,
  AppUnderTest,
  Bounds,
  Coordinates,
  DeviceFileEntry,
  DeviceInfo,
  DeviceOrientation,
  DeviceSelector,
  DoctorCheck,
  DoubleTapOptions,
  DragGesture,
  ElementDoubleTapOptions,
  ElementDragOptions,
  ElementDragTarget,
  ElementFillOptions,
  ElementLongPressOptions,
  ElementSelector,
  ElementTapOptions,
  ElementWaitOptions,
  ForegroundApp,
  InstalledApp,
  KeyboardState,
  LaunchOptions,
  LongPressOptions,
  MobileContextInfo,
  MobileElementSnapshot,
  NativeAgentCommandParams,
  NativeAgentCommandResponse,
  NativeAgentMethod,
  NetworkCapabilities,
  NetworkRedactionOptions,
  NetworkRequestRecord,
  NormalizedCapabilities,
  RecordingStopOptions,
  SwipeGesture,
  WebViewEndpoint,
  WebViewSelector
} from '@astur-mobile/protocol';
import {
  centerOf,
  connectNativeAgentClient,
  findElement,
  findElements,
  formatSelector,
  applyBodyLimit,
  AsturError,
  delay,
  FLUTTER_NETWORK_CAPABILITIES,
  FlutterVmService,
  isPrintableCharacter,
  resolveRedactionOptions,
  toNetworkRecords,
  DEFAULT_METRO_URL,
  REACT_NATIVE_NETWORK_CAPABILITIES,
  ReactNativeNetworkObserver,
  browserUnsupported,
  defaultBrowserId,
  preparePointerTargetForKeyboard,
  TimeoutError,
  waitFor,
  CdpWebEvaluator,
  type BrowserCapabilities,
  type BrowserEngine,
  type NativeAgentClient,
  type PlatformDriver,
  type PlatformSession,
  type WebEvaluator
} from '@astur-mobile/core';
import { run, runText, spawnCommand, spawnDetached } from './command.js';
import { parseUiAutomatorXml } from './uiautomatorXml.js';
import { FlutterProcess } from './flutter/process.js';
import { isFlutterApk } from './flutter/detect.js';

export interface AndroidDriverOptions {
  adbPath?: string;
  emulatorPath?: string;
  aaptPath?: string;
}

export interface AndroidApkMetadata {
  packageName: string;
  launchActivity?: string;
  versionName?: string;
}

interface DevtoolsTarget {
  id?: string;
  title?: string;
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

interface AndroidNativeAgentArtifacts {
  appApkPath: string;
  testApkPath: string;
}

interface AndroidNativeAgentRuntime {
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
const runningAndroidAgents = new Map<AndroidNativeAgentRuntime, { adbPath: string; deviceId: string }>();
let androidAgentExitHandlerInstalled = false;

function stopOnExit(runtime: AndroidNativeAgentRuntime, adbPath: string, deviceId: string): void {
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

function stopAndroidAgentsLeftRunning(): void {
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

interface FlutterRuntime {
  process: FlutterProcess;
  vm?: FlutterVmService;
  started: boolean;
  /** Foreground component captured at first launch, used to re-foreground after a hot restart. */
  component?: { packageName: string; activity: string };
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
        'BrowserStack execution is scaffolded by Astur init, but the cloud driver is not implemented in this alpha. Use a local Android emulator or real device for now.',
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

class AndroidSession implements PlatformSession {
  readonly deviceInfo: DeviceInfo;
  readonly capabilities: NormalizedCapabilities;
  private readonly adbPath: string;
  private nativeAgent?: NativeAgentClient;
  private readonly nativeAgentRuntime?: AndroidNativeAgentRuntime;
  private readonly unsupportedAgentMethods = new Set<NativeAgentMethod>();
  private recording?: {
    child: ChildProcess;
    remotePath: string;
  };
  private readonly forwardedWebViewPorts = new Set<number>();
  /** Screen bounds; invalidated on rotation. See {@link getViewport}. */
  private cachedViewport?: Bounds;
  /**
   * Whether this session has been asked to observe network traffic.
   *
   * The Dart profiler setting is per-ISOLATE and every reset hot-restarts
   * into a new one, so the intent is remembered here and re-applied after
   * each restart — otherwise observation silently stops after the first test.
   */
  private networkObservationRequested = false;

  /**
   * React Native's CDP Network subscription, created lazily on the first
   * capabilities/requests call.
   *
   * `undefined` means "not looked for yet"; `null` means "looked and there is
   * no debuggable target", which is the normal answer for a release build and
   * must not be retried on every call — probing costs an HTTP round trip.
   */
  private reactNativeNetwork?: ReactNativeNetworkObserver | null;

  private readonly flutter?: FlutterRuntime;

  constructor(
    adbPath: string,
    deviceInfo: DeviceInfo,
    capabilities: NormalizedCapabilities,
    nativeAgentRuntime?: AndroidNativeAgentRuntime,
    flutter?: FlutterRuntime
  ) {
    this.adbPath = adbPath;
    // Report the engine that actually serves the tree, so tests can adapt to
    // Flutter's on-screen-only snapshots without inspecting how they were run.
    this.deviceInfo = { ...deviceInfo, uiEngine: flutter ? 'flutter' : 'native' };
    this.capabilities = capabilities;
    this.nativeAgentRuntime = nativeAgentRuntime;
    this.nativeAgent = nativeAgentRuntime?.client;
    this.flutter = flutter;
  }

  /** Starts the Flutter app via `flutter run` on first launch, hot-restarts on subsequent ones. */
  private async launchFlutter(): Promise<void> {
    const flutter = this.flutter!;
    if (!flutter.started) {
      const url = await flutter.process.start();
      flutter.vm = new FlutterVmService({ url });
      await flutter.vm.connect();
      flutter.started = true;
      // `flutter run` leaves the app in the foreground; capture its component so
      // later resets can bring it back to the front (see below).
      flutter.component = await this.detectForegroundComponent().catch(() => undefined);
      return;
    }
    // Foreground the app FIRST, before the hot restart. Test resets tap the home
    // button, which backgrounds the app and tears its Flutter surface down to 0x0.
    // Hot-restarting a surfaceless engine is racy: the new isolate can come up
    // without the view ever reporting a real size, so reattach's readiness wait
    // (which gates on a non-zero physicalSize) times out and the app-shell never
    // appears. Bringing the task to the front first re-creates the surface, so the
    // restart runs with a live, sized view. Reorder the existing task (no relaunch,
    // which would detach `flutter run`).
    await this.foregroundFlutterApp(flutter.component);
    await flutter.process.hotRestart();
    // Re-assert the foreground in case anything (the restart, a lingering launcher
    // transition) left the app behind, then rebind: hot restart spins up a fresh
    // Dart isolate, so reads must target it, not the dead one (empty tree).
    await this.foregroundFlutterApp(flutter.component);
    let ready: boolean;
    try {
      ready = (await flutter.vm?.reattach()) ?? false;
    } catch {
      // Rebinding can fail outright rather than just come back unready — most
      // often `getVM` never answers, because the VM service went away with the
      // isolate the restart replaced. Nothing on this connection will work
      // again, so retrying or re-foregrounding cannot help. Tear the whole
      // `flutter run` session down and bring up a fresh one: that costs a few
      // seconds, whereas leaving it dead fails this test and every test after
      // it in the same worker.
      await this.restartFlutterSession();
      return;
    }
    // A hot restart can bring the engine back surfaceless (the view never reports
    // a non-zero size), in which case the new isolate is bound but every tree read
    // is unlaid-out (0x0 bounds → nothing visible) and the app-shell wait times
    // out. Re-foreground to recreate the surface and re-check readiness on the
    // live isolate. Bounded, so a genuinely stuck app still fails fast.
    for (let attempt = 0; !ready && flutter.vm && attempt < 3; attempt += 1) {
      await this.foregroundFlutterApp(flutter.component);
      ready = await flutter.vm.ensureReady();
    }

    // The hot restart bound a fresh isolate, which does not inherit the HTTP
    // profiler setting. Re-apply it so observation survives a reset instead of
    // going quiet — a silently empty request list is the worst failure mode
    // this feature has.
    if (this.networkObservationRequested) {
      await flutter.vm?.enableHttpProfiling().catch(() => undefined);
    }
  }

  /**
   * Tears down the `flutter run` session and starts a clean one.
   *
   * The recovery path for a Dart VM service that has stopped answering. Resets
   * the runtime to its pre-launch state first so a failure part-way through
   * cannot leave a half-attached session behind for the next test to inherit.
   */
  private async restartFlutterSession(): Promise<void> {
    const flutter = this.flutter!;

    await flutter.vm?.dispose().catch(() => undefined);
    await flutter.process.stop().catch(() => undefined);
    flutter.vm = undefined;
    flutter.started = false;

    const url = await flutter.process.start();
    flutter.vm = new FlutterVmService({ url });
    await flutter.vm.connect();
    flutter.started = true;
    flutter.component = await this.detectForegroundComponent().catch(() => undefined);
  }

  /** Reads the currently focused app component (package/activity) from the platform. */
  private async detectForegroundComponent(): Promise<{ packageName: string; activity: string } | undefined> {
    const parse = (text: string): { packageName: string; activity: string } | undefined => {
      const match =
        text.match(/Resumed(?:Activity)?[^\n]*\{[^}]*\s([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/) ??
        text.match(/mCurrentFocus=Window\{[^}]*\s([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/);
      if (!match) {
        return undefined;
      }
      const [, packageName, rawActivity] = match;
      const activity = rawActivity.startsWith('.') ? `${packageName}${rawActivity}` : rawActivity;
      return { packageName, activity };
    };

    return (
      parse(await this.adbText(['shell', 'dumpsys', 'activity', 'activities']).catch(() => '')) ??
      parse(await this.adbText(['shell', 'dumpsys', 'window']).catch(() => ''))
    );
  }

  /** Brings the (already-running) Flutter app's task back to the foreground without relaunching it. */
  private async foregroundFlutterApp(component?: { packageName: string; activity: string }): Promise<void> {
    if (!component) {
      return;
    }
    await this.adb([
      'shell',
      'am',
      'start',
      '--activity-reorder-to-front',
      '-n',
      `${component.packageName}/${component.activity}`
    ]).catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.flutter) {
      await this.flutter.vm?.dispose().catch(() => undefined);
      await this.flutter.process.stop().catch(() => undefined);
    }

    this.reactNativeNetwork?.dispose();
    this.reactNativeNetwork = undefined;

    if (this.recording) {
      await this.stopRecording().catch(() => undefined);
    }

    await Promise.all(
      [...this.forwardedWebViewPorts].map((port) => this.adb(['forward', '--remove', `tcp:${port}`]).catch(() => undefined))
    );
    this.forwardedWebViewPorts.clear();

    if (this.nativeAgentRuntime) {
      runningAndroidAgents.delete(this.nativeAgentRuntime);
    }

    if (this.nativeAgentRuntime?.hostPort) {
      await this.adb(['forward', '--remove', `tcp:${this.nativeAgentRuntime.hostPort}`]).catch(() => undefined);
    }

    this.nativeAgentRuntime?.process?.kill('SIGINT');

    // Stop the instrumentation (test package) first — it is the process that
    // holds the UiAutomation slot — then the agent app package.
    if (this.nativeAgentRuntime?.testPackage) {
      await this.adb(['shell', 'am', 'force-stop', this.nativeAgentRuntime.testPackage]).catch(() => undefined);
    }

    if (this.nativeAgentRuntime?.packageName) {
      await this.adb(['shell', 'am', 'force-stop', this.nativeAgentRuntime.packageName]).catch(() => undefined);
    }

    return;
  }

  async installApp(path: string): Promise<void> {
    // In Flutter mode the app is installed (and signature conflicts resolved) by
    // `flutter run` when the session launches, so skip the adb install here.
    if (this.flutter) {
      return;
    }

    try {
      await this.adb(['install', '-r', path]);
    } catch (error) {
      // Typically another flavour of the same app (the React Native and Flutter
      // demos share a package name): an install over the top is refused, and
      // only an uninstall, which deletes the app's data, can resolve it. That is
      // the user's call, so say how rather than guessing.
      const clash = /INSTALL_FAILED_UPDATE_INCOMPATIBLE.*?Existing package (\S+)/.exec(
        error instanceof Error ? error.message : ''
      );
      if (clash) {
        throw new AsturError(
          'ANDROID_APP_SIGNATURE_MISMATCH',
          `The device already has ${clash[1]} signed with a different key, so ${path} cannot be installed over it. `
            + 'This usually means another build of the same app is installed. Uninstall it '
            + `(adb uninstall ${clash[1]}), or set ASTUR_ANDROID_APP_FORCE_INSTALL=1 to have Astur uninstall it first; `
            + 'either way the app\'s data is cleared.',
          { path, packageName: clash[1], cause: error }
        );
      }
      throw error;
    }
  }

  async isInstalledAppCurrent(identifier: string, path: string): Promise<boolean | undefined> {
    return installedApkMatches((args) => this.adbText(args), identifier, path);
  }

  async isAppInstalled(identifier: string): Promise<boolean> {
    const output = await this.adbText(['shell', 'pm', 'path', identifier]).catch(() => '');
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .some((line) => line.startsWith('package:'));
  }

  async uninstallApp(identifier: string): Promise<void> {
    await this.adb(['uninstall', identifier]);
  }

  async launchApp(options: LaunchOptions = {}): Promise<void> {
    if (options.url) {
      await this.openWeb(options.url);
      return;
    }

    if (this.flutter) {
      await this.launchFlutter();
      return;
    }

    const app = options.app ?? this.capabilities.app;
    const packageName = app?.packageName ?? app?.bundleId;

    if (!packageName) {
      throw new AsturError(
        'ANDROID_PACKAGE_REQUIRED',
        'Android launch requires app.packageName. Astur does not infer package names from APKs yet.'
      );
    }

    if (app?.activity) {
      await this.adb(['shell', 'am', 'start', '-n', `${packageName}/${app.activity}`]);
      return;
    }

    await this.adb([
      'shell',
      'monkey',
      '-p',
      packageName,
      '-c',
      'android.intent.category.LAUNCHER',
      '1'
    ]);
  }

  async terminateApp(): Promise<void> {
    // In Flutter mode the `flutter run` process owns the app lifecycle; a hard
    // force-stop would detach it. Resets re-run main() via hot restart on the
    // next launchApp() instead, so terminate is a no-op here.
    if (this.flutter) {
      return;
    }
    const packageName = this.resolvePackageName();
    await this.adb(['shell', 'am', 'force-stop', packageName]);
  }

  async clearAppData(identifier: string): Promise<void> {
    await this.adb(['shell', 'pm', 'clear', identifier]);
  }

  async clearAppCache(identifier: string): Promise<void> {
    await this.adb(['shell', 'pm', 'clear', '--cache-only', identifier]);
  }

  async grantPermission(identifier: string, permission: string): Promise<void> {
    await this.adb(['shell', 'pm', 'grant', identifier, normalizeAndroidPermission(permission)]);
  }

  async revokePermission(identifier: string, permission: string): Promise<void> {
    await this.adb(['shell', 'pm', 'revoke', identifier, normalizeAndroidPermission(permission)]);
  }

  async resetApp(options: AppResetOptions = {}): Promise<void> {
    const app = options.app ?? {
      ...this.capabilities.app,
      path: options.path ?? this.capabilities.app?.path,
      packageName: options.packageName ?? this.capabilities.app?.packageName,
      bundleId: options.bundleId ?? this.capabilities.app?.bundleId
    };
    const packageName = options.packageName ?? options.bundleId ?? app.packageName ?? app.bundleId;

    if (!packageName) {
      throw new AsturError('ANDROID_PACKAGE_REQUIRED', 'Android reset requires app.packageName.');
    }

    await this.adb(['shell', 'am', 'force-stop', packageName]).catch(() => undefined);

    if (options.reinstall) {
      const path = options.path ?? app.path;
      if (!path) {
        throw new AsturError('APP_PATH_REQUIRED', 'Android reinstall reset requires an app path.');
      }

      await this.adb(['uninstall', packageName]).catch(() => undefined);
      await this.installApp(path);
    } else {
      await this.clearAppData(packageName);
    }

    if (options.launch) {
      await this.launchApp({ app });
    }
  }

  async setOrientation(orientation: DeviceOrientation): Promise<void> {
    // Rotation swaps the screen's width and height, so any cached viewport is
    // now wrong. Drop it before the rotation rather than after, so a failure
    // part-way through cannot leave a stale rectangle behind.
    this.cachedViewport = undefined;

    if (this.nativeAgent?.info.capabilities.includes('device.setOrientation')) {
      try {
        const command = await this.tryNativeCommand('device.setOrientation', { orientation });
        if (command.ok) {
          return;
        }
      } catch {
        // Orientation is a lifecycle control; fall through to Android shell APIs
        // when the agent cannot apply it directly.
      }
    }

    const rotation = androidRotationForOrientation(orientation);

    await this.adb(['shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0']).catch(() => undefined);
    await this.adb(['shell', 'settings', 'put', 'system', 'user_rotation', String(rotation)]).catch(() => undefined);

    try {
      await this.adb(['shell', 'cmd', 'window', 'user-rotation', 'lock', String(rotation)]);
      await this.adb(['shell', 'cmd', 'window', 'fixed-to-user-rotation', 'enabled']).catch(() => undefined);
    } catch {
      // Older Android images may not expose cmd window user-rotation.
      // The settings writes above are the compatibility path.
    }

    await delay(500);
  }

  async getOrientation(): Promise<DeviceOrientation> {
    // `user_rotation` only reflects reality while rotation is locked, which is
    // exactly the state setOrientation leaves the device in. When rotation is
    // still automatic the setting is stale, so derive the answer from the
    // viewport instead — that cannot disagree with what is on screen.
    const locked = (await this.adbText(['shell', 'settings', 'get', 'system', 'accelerometer_rotation'])).trim();
    if (locked === '0') {
      const rotation = Number.parseInt(
        (await this.adbText(['shell', 'settings', 'get', 'system', 'user_rotation'])).trim(),
        10
      );
      if (Number.isInteger(rotation)) {
        return androidOrientationForRotation(rotation);
      }
    }

    const viewport = await this.getViewport();
    return viewport.width > viewport.height ? 'landscape' : 'portrait';
  }

  async listApps(options: { system?: boolean } = {}): Promise<InstalledApp[]> {
    const output = await this.adbText([
      'shell',
      'pm',
      'list',
      'packages',
      options.system ? '-a' : '-3'
    ]);
    return parseAndroidPackageList(output, options.system === true);
  }

  async getForegroundApp(): Promise<ForegroundApp | undefined> {
    return parseAndroidForegroundApp(await this.adbText(['shell', 'dumpsys', 'window', 'windows']))
      ?? parseAndroidForegroundApp(await this.adbText(['shell', 'dumpsys', 'activity', 'activities']));
  }

  async lockDevice(): Promise<void> {
    await this.pressKey('SLEEP');
  }

  async unlockDevice(): Promise<void> {
    await this.pressKey('WAKEUP');
    await this.adb(['shell', 'wm', 'dismiss-keyguard']).catch(() => undefined);
  }

  async isDeviceLocked(): Promise<boolean> {
    return parseAndroidLockState(await this.adbText(['shell', 'dumpsys', 'window']));
  }

  async getTree(): Promise<MobileElementSnapshot> {
    if (this.flutter?.vm) {
      return this.flutter.vm.getTree();
    }

    const command = await this.tryNativeCommand('tree.get');
    if (command.ok) {
      return command.result;
    }

    const remotePath = '/sdcard/astur-window.xml';
    await this.adb(['shell', 'uiautomator', 'dump', remotePath]);
    const xml = await this.adbText(['shell', 'cat', remotePath]);
    return parseUiAutomatorXml(xml);
  }

  /**
   * Screen bounds, in the same coordinate space as element snapshots.
   *
   * Deliberately sourced from {@link getTree}, which already routes to whichever
   * engine is authoritative for this session. Callers compare this rectangle
   * against element bounds to size scroll gestures, so the two must come from
   * the same space — under Flutter, elements are measured by the Dart VM, and
   * mixing in a rectangle from the UiAutomator hierarchy silently skews every
   * geometry decision. `adb shell wm size` is cheaper than both but reports the
   * *unrotated* physical display, so it cannot answer this at all in landscape.
   *
   * Cached because it is read once per scroll gesture and only changes on
   * rotation, which invalidates it explicitly.
   */
  async getViewport(): Promise<Bounds> {
    this.cachedViewport ??= (await this.getTree()).bounds;
    return this.cachedViewport;
  }

  async findElement(selector: ElementSelector): Promise<MobileElementSnapshot | undefined> {
    if (this.shouldUseNativeElementCommand(selector)) {
      const command = await this.tryNativeCommand('element.find', { selector });
      if (command.ok) {
        return command.result;
      }
      if (this.flutter?.vm) {
        return undefined;
      }
    }

    return findElement(await this.getTree(), selector);
  }

  async findElements(selector: ElementSelector): Promise<MobileElementSnapshot[]> {
    // Agent builds that predate element.findAll do not advertise it; fall back to
    // the tree snapshot (the same path queryAll used before this hook existed)
    // instead of failing required-mode runs against an older installed agent.
    if (this.shouldUseNativeElementCommand(selector)
      && this.nativeAgent?.info.capabilities.includes('element.findAll')) {
      const command = await this.tryNativeCommand('element.findAll', { selector });
      if (command.ok) {
        return command.result;
      }
      if (this.flutter?.vm) {
        return [];
      }
    }

    return findElements(await this.getTree(), selector);
  }

  async findManyElements(selectors: ElementSelector[]): Promise<MobileElementSnapshot[]> {
    if (selectors.every((selector) => this.shouldUseNativeElementCommand(selector))
      && this.nativeAgent?.info.capabilities.includes('element.findMany')) {
      const command = await this.tryNativeCommand('element.findMany', { selectors });
      if (command.ok) {
        return command.result;
      }
    }

    // A mixed batch under Flutter: `native` selectors must go to the agent
    // while the rest resolve against the Dart VM tree. Read that tree once and
    // reuse it, rather than letting each selector trigger its own on-device
    // walk — the walk is the expensive part, and N snapshots taken at N
    // different moments would also stop the batch describing a single instant.
    if (this.flutter?.vm && selectors.some((selector) => selector.strategy === 'native')) {
      const nativeSelectors = selectors.filter((selector) => selector.strategy === 'native');
      const treeSelectors = selectors.filter((selector) => selector.strategy !== 'native');
      const [nativeGroups, tree] = await Promise.all([
        Promise.all(nativeSelectors.map((selector) => this.findElements(selector))),
        treeSelectors.length ? this.getTree() : undefined
      ]);

      return [
        ...nativeGroups.flat(),
        ...(tree ? treeSelectors.flatMap((selector) => findElements(tree, selector)) : [])
      ];
    }

    const root = await this.getTree();
    return selectors.flatMap((selector) => findElements(root, selector));
  }

  async waitForElement(
    selector: ElementSelector,
    options: ElementWaitOptions = {}
  ): Promise<MobileElementSnapshot> {
    const state = options.state ?? 'attached';

    if (this.shouldUseNativeElementCommand(selector)) {
      const command = await this.tryNativeCommand('element.wait', {
        selector,
        options: {
          ...options,
          state
        }
      });
      if (command.ok && command.result) {
        return command.result;
      }

      // The agent has already waited the full timeout and found nothing.
      // Polling again on the host would double how long a wrong selector takes
      // to fail, and could not see anything the agent did not.
      if (command.ok && state !== 'hidden') {
        const timeout = options.timeout ?? this.capabilities.timeout;
        throw new TimeoutError(`Timed out waiting for ${formatSelector(selector)} to be ${state}`, {
          selector,
          state,
          timeout
        });
      }
    }

    return waitFor(
      async () => {
        const element = await this.findElement(selector);

        if (!element) {
          return undefined;
        }

        if (state === 'visible' && !element.visible) {
          return undefined;
        }

        if (state === 'hidden') {
          return element.visible ? undefined : element;
        }

        return element;
      },
      {
        timeout: options.timeout ?? this.capabilities.timeout,
        interval: options.interval,
        message: `Timed out waiting for ${formatSelector(selector)} to be ${state}`
      }
    );
  }

  async waitForElementHidden(selector: ElementSelector, options: ElementWaitOptions = {}): Promise<void> {
    if (this.shouldUseNativeElementCommand(selector)) {
      const command = await this.tryNativeCommand('element.wait', {
        selector,
        options: {
          ...options,
          state: 'hidden'
        }
      });
      if (command.ok) {
        return;
      }
    }

    await waitFor(
      async () => {
        const element = await this.findElement(selector);
        return !element || !element.visible;
      },
      {
        timeout: options.timeout ?? this.capabilities.timeout,
        interval: options.interval,
        message: `Timed out waiting for ${formatSelector(selector)} to be hidden`
      }
    );
  }

  async tapElement(selector: ElementSelector, options: ElementTapOptions = {}): Promise<void> {
    if (this.usesNativeElementActions) {
      const command = await this.tryNativeElementAction('element.tap', { selector, options });
      if (command.ok) {
        return;
      }
    }

    let element = await this.waitForElement(selector, { ...options, state: 'visible' });
    const dismissed = await preparePointerTargetForKeyboard(this, centerOf(element.bounds), options.keyboard);
    if (dismissed) {
      element = await this.waitForElement(selector, { ...options, state: 'visible' });
    }

    await this.tap(centerOf(element.bounds));
  }

  async doubleTapElement(selector: ElementSelector, options: ElementDoubleTapOptions = {}): Promise<void> {
    if (this.usesNativeElementActions) {
      const command = await this.tryNativeElementAction('element.doubleTap', { selector, options });
      if (command.ok) {
        return;
      }
    }

    let element = await this.waitForElement(selector, { ...options, state: 'visible' });
    const dismissed = await preparePointerTargetForKeyboard(this, centerOf(element.bounds), options.keyboard);
    if (dismissed) {
      element = await this.waitForElement(selector, { ...options, state: 'visible' });
    }

    await this.doubleTap(centerOf(element.bounds), { intervalMs: options.intervalMs });
  }

  async longPressElement(selector: ElementSelector, options: ElementLongPressOptions = {}): Promise<void> {
    if (this.usesNativeElementActions) {
      const command = await this.tryNativeElementAction('element.longPress', { selector, options });
      if (command.ok) {
        return;
      }
    }

    let element = await this.waitForElement(selector, { ...options, state: 'visible' });
    const dismissed = await preparePointerTargetForKeyboard(this, centerOf(element.bounds), options.keyboard);
    if (dismissed) {
      element = await this.waitForElement(selector, { ...options, state: 'visible' });
    }

    await this.longPress(centerOf(element.bounds), { durationMs: options.durationMs });
  }

  async fillElement(selector: ElementSelector, value: string, options: ElementFillOptions = {}): Promise<void> {
    // UiAutomator can see Flutter's Semantics wrapper for an id, but setText()
    // on that wrapper may report success without updating the nested TextField.
    // Keep ordinary Flutter fills on the VM/IME path; by.native() remains an
    // explicit request to operate through the native agent.
    if (this.usesNativeElementActions) {
      const command = await this.tryNativeElementAction('element.fill', { selector, value, options });
      if (command.ok) {
        return;
      }

      // The fallback below types through `adb shell input`, which is the
      // legacy path, not the agent. A failed agent fill may only take it when
      // the policy allows legacy fallback.
      if (command.failure && !allowsLegacyFallback(this.capabilities, 'failure')) {
        throw agentCommandFailed(this.nativeAgent?.endpoint, 'element.fill', command.failure);
      }
    }

    const element = await this.waitForElement(selector, { ...options, state: 'visible' });
    await preparePointerTargetForKeyboard(this, centerOf(element.bounds), options.keyboard);
    await this.tap(centerOf(element.bounds));
    // Tapping the field focuses it and raises the soft keyboard, but the IME input
    // connection attaches a beat after the tap returns. `input text` sent into that
    // gap silently drops its leading character(s) — the race widens on a loaded
    // emulator (e.g. after several hot-restarts), which is why the first field of a
    // form intermittently loses its first letter. Wait for the keyboard to actually
    // be up before typing so the whole string registers.
    await this.waitForKeyboardVisible();
    await this.adb(['shell', 'input', 'text', escapeAndroidInputText(value)]);
  }

  /** Polls until the soft keyboard reports visible (then settles), or a deadline elapses. */
  private async waitForKeyboardVisible(): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (Date.now() <= deadline) {
      if ((await this.getKeyboardState().catch(() => ({ visible: false }))).visible) {
        // The IME window is shown, but its input connection binds a beat later; a
        // short settle keeps the first characters from being dropped.
        await delay(150);
        return;
      }

      await delay(50);
    }
  }

  async dragElement(
    selector: ElementSelector,
    target: ElementDragTarget,
    options: ElementDragOptions = {}
  ): Promise<void> {
    if (this.usesNativeElementActions) {
      const command = await this.tryNativeElementAction('element.drag', { selector, target, options });
      if (command.ok) {
        return;
      }
    }

    let source = await this.waitForElement(selector, { ...options, state: 'visible' });
    const dismissed = await preparePointerTargetForKeyboard(this, centerOf(source.bounds), options.keyboard);
    if (dismissed) {
      source = await this.waitForElement(selector, { ...options, state: 'visible' });
    }

    const end = isElementSelectorTarget(target)
      ? centerOf((await this.waitForElement(target.selector, {
        timeout: options.timeout,
        interval: options.interval,
        state: 'visible'
      })).bounds)
      : target;

    await this.drag({
      start: centerOf(source.bounds),
      end,
      durationMs: options.durationMs
    });
  }

  private shouldUseNativeElementCommand(selector: ElementSelector): boolean {
    return !this.flutter?.vm
      || selector.strategy === 'native';
  }
  // ^ The single rule for "resolve this through the UiAutomator agent", used by
  // finds, waits and actions alike.
  //
  // Under Flutter the Dart VM is authoritative and `by.native()` is the *only*
  // opt-in to the agent. Routing ordinary id-based actions through the agent as
  // well looks tempting — the node is right there in the hierarchy — but a
  // Flutter Semantics wrapper is frequently not clickable in its own right (the
  // actionable node is merged beneath it), so `element.tap` either fails
  // outright or dispatches to a container and is swallowed. Resolving bounds
  // from the VM and tapping the coordinate works for every widget.

  // Coordinate gestures bypass the agent under Flutter — measured, not assumed:
  // an agent `gesture.tap` on a Flutter view is accepted and reported as
  // successful while delivering nothing to the app (tapping a nav tab at its
  // exact centre left the route unchanged; `adb shell input tap` at the very
  // same coordinate navigated). UiAutomator injects through the accessibility
  // layer, which Flutter's single surface does not consume as a real pointer
  // event, so `input` is the only path that reaches the engine.
  //
  // Note this is NOT a coordinate-space problem: the Dart VM extractor
  // multiplies every offset by devicePixelRatio, so VM snapshots, UiAutomator
  // and `input` all agree in physical pixels.
  /**
   * True when Flutter's Dart VM — not the UiAutomator agent — owns interaction.
   *
   * Connecting the agent for Flutter sessions (so `by.native()` can resolve)
   * silently re-routed every operation that short-circuits on `tryNativeCommand`
   * before reaching its `if (this.flutter?.vm)` branch, orphaning the
   * Flutter-specific handling. Gate those call sites on this so the agent is
   * used for element *resolution* only, never for driving the app.
   */
  private get flutterDrivesInteraction(): boolean {
    return Boolean(this.flutter?.vm);
  }

  /**
   * Whether the agent's element *action* commands (element.tap, element.drag,
   * element.fill …) may be used.
   *
   * Resolution and action are separate decisions. `by.native()` always resolves
   * through the agent — that is its whole point — but acting through it on a
   * Flutter node fails: UiObject2 drives the accessibility layer, and a Flutter
   * Semantics wrapper is usually not clickable in its own right, so the command
   * errors or dispatches to a container and is swallowed. Under Flutter, resolve
   * with the agent and then act on the resulting coordinates via the shell.
   */
  private get usesNativeElementActions(): boolean {
    return !this.flutterDrivesInteraction;
  }

  async tap(target: Coordinates): Promise<void> {
    if (!this.flutterDrivesInteraction) {
      const command = await this.tryNativeCommand('gesture.tap', { target });
      if (command.ok) {
        return;
      }
    }

    await this.adb(['shell', 'input', 'tap', String(target.x), String(target.y)]);
  }

  async doubleTap(target: Coordinates, options: DoubleTapOptions = {}): Promise<void> {
    if (!this.flutterDrivesInteraction) {
      const command = await this.tryNativeCommand('gesture.doubleTap', { target, options });
      if (command.ok) {
        return;
      }
    }

    // Two shell taps: a host round-trip plus an on-device `input` start can
    // approach Android's ~300 ms double-tap window, so this is the least
    // reliable gesture on the Flutter path. Issue both in ONE adb invocation to
    // remove the second host round-trip from the gap.
    if (this.flutterDrivesInteraction) {
      const x = String(target.x);
      const y = String(target.y);
      const gapSeconds = ((options.intervalMs ?? 80) / 1000).toFixed(3);
      await this.adb(['shell', `input tap ${x} ${y}; sleep ${gapSeconds}; input tap ${x} ${y}`]);
      return;
    }

    await this.tap(target);
    await delay(options.intervalMs ?? 80);
    await this.tap(target);
  }

  async longPress(target: Coordinates, options: LongPressOptions = {}): Promise<void> {
    if (!this.flutterDrivesInteraction) {
      const command = await this.tryNativeCommand('gesture.longPress', { target, options });
      if (command.ok) {
        return;
      }
    }

    const durationMs = options.durationMs ?? 800;
    await this.adb([
      'shell',
      'input',
      'swipe',
      String(target.x),
      String(target.y),
      String(target.x),
      String(target.y),
      String(durationMs)
    ]);
  }

  async fill(selector: ElementSelector, value: string): Promise<void> {
    await this.fillElement(selector, value);
  }

  async pressKey(key: string): Promise<void> {
    // A single printable character is a request to type it, not a raw keycode.
    // `input keyevent` would read it as a number: keycode 4 is BACK, so
    // `pressKey('4')` used to leave the screen instead of typing a 4 (digits
    // are KEYCODE_0 = 7 through KEYCODE_9 = 16). Routing to `input text` types
    // the character and matches iOS, so a digit-by-digit OTP flow needs no
    // platform branch. Multi-character input still falls through, which keeps
    // both the named aliases and any raw numeric keycode working.
    if (isPrintableCharacter(key)) {
      await this.typeText(key);
      return;
    }

    await this.adb(['shell', 'input', 'keyevent', normalizeAndroidKey(key)]);
  }

  async typeText(text: string): Promise<void> {
    if (!text) {
      return;
    }

    // Deliberately the shell rather than the agent. `input text` delivers to
    // whatever view holds focus, which is exactly this API's contract — there
    // is no element for the agent to resolve. Going through the agent would
    // also make this throw on sessions running `agent.mode: 'required'` against
    // an installed build that predates the command.
    //
    // The device shell parses the argument before `input` sees it, so a bare
    // string loses everything after the first space and a leading `-` reads as
    // a flag; hence the quoting.
    await this.adb(['shell', 'input', 'text', quoteAndroidInputText(text)]);
  }

  async swipe(gesture: SwipeGesture): Promise<void> {
    const command = await this.tryNativeCommand('gesture.swipe', { gesture });
    if (command.ok) {
      return;
    }

    await this.adb([
      'shell',
      'input',
      'swipe',
      String(gesture.start.x),
      String(gesture.start.y),
      String(gesture.end.x),
      String(gesture.end.y),
      String(gesture.durationMs ?? 300)
    ]);
  }

  async drag(gesture: DragGesture): Promise<void> {
    const command = await this.tryNativeCommand('gesture.drag', { gesture });
    if (command.ok) {
      return;
    }

    await this.adb([
      'shell',
      'input',
      'swipe',
      String(gesture.start.x),
      String(gesture.start.y),
      String(gesture.end.x),
      String(gesture.end.y),
      String(gesture.durationMs ?? 700)
    ]);
  }

  async startRecording(): Promise<void> {
    if (this.recording) {
      throw new AsturError('RECORDING_ALREADY_STARTED', 'Android screen recording is already running for this session.');
    }

    const remotePath = `/sdcard/astur-recording-${process.pid}-${Date.now()}.mp4`;
    const child = spawnCommand(this.adbPath, ['-s', this.deviceInfo.id, 'shell', 'screenrecord', remotePath]);
    this.recording = { child, remotePath };
    await delay(500);
  }

  async stopRecording(options: RecordingStopOptions = {}): Promise<Buffer | undefined> {
    const recording = this.recording;
    if (!recording) {
      return undefined;
    }

    this.recording = undefined;
    await this.adb(['shell', 'pkill', '-2', 'screenrecord']).catch(() => undefined);
    await waitForProcessExit(recording.child, 10_000);
    await this.waitForRemoteFileStable(recording.remotePath, 5_000);

    if (options.discard) {
      await this.adb(['shell', 'rm', '-f', recording.remotePath]).catch(() => undefined);
      return undefined;
    }

    try {
      const result = await this.adb(['exec-out', 'cat', recording.remotePath], 200 * 1024 * 1024);
      return result.stdout.length ? result.stdout : undefined;
    } finally {
      await this.adb(['shell', 'rm', '-f', recording.remotePath]).catch(() => undefined);
    }
  }

  private async waitForRemoteFileStable(remotePath: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastSize = -1;
    let stableReads = 0;

    while (Date.now() <= deadline) {
      const size = await this.remoteFileSize(remotePath).catch(() => 0);

      if (size > 0 && size === lastSize) {
        stableReads += 1;
        if (stableReads >= 2) {
          return;
        }
      } else {
        stableReads = 0;
        lastSize = size;
      }

      await delay(250);
    }
  }

  private async remoteFileSize(remotePath: string): Promise<number> {
    const output = await this.adbText(['shell', 'stat', '-c', '%s', remotePath]);
    const size = Number(output.trim());
    return Number.isFinite(size) ? size : 0;
  }

  async screenshot(): Promise<Buffer> {
    const result = await this.adb(['exec-out', 'screencap', '-p']);
    return result.stdout;
  }

  async pushFile(localPath: string, remotePath: string): Promise<void> {
    await this.adb(['push', localPath, remotePath]);
  }

  async pullFile(remotePath: string): Promise<Buffer> {
    const result = await this.adb(['exec-out', 'cat', remotePath], 200 * 1024 * 1024);
    return result.stdout;
  }

  async removeFile(remotePath: string): Promise<void> {
    await this.adb(['shell', 'rm', '-rf', remotePath]);
  }

  async listFiles(remotePath: string): Promise<DeviceFileEntry[]> {
    const output = await this.adbText(['shell', 'ls', '-la', remotePath]);
    return parseAndroidLs(output, remotePath);
  }

  async openWeb(url: string): Promise<void> {
    await this.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url]);
  }

  /** Package id of the browser this session drives. */
  private browserPackage(): string {
    return this.capabilities.browser?.id ?? defaultBrowserId(this.browserEngine());
  }

  private browserEngine(): BrowserEngine {
    return this.capabilities.browser?.engine ?? 'chrome';
  }

  async getBrowserCapabilities(): Promise<BrowserCapabilities> {
    const engine = this.browserEngine();
    if (engine !== 'chrome') {
      return browserUnsupported('android', `${engine} does not run on Android; use engine 'chrome'`);
    }

    const identifier = this.browserPackage();
    const installed = await this.adbText(['shell', 'pm', 'list', 'packages', identifier])
      .then((output) => output.includes(`package:${identifier}`))
      .catch(() => false);

    if (!installed) {
      return browserUnsupported('android', `${identifier} is not installed on this device`);
    }

    return {
      supported: true,
      engine,
      identifier,
      coverage: `Chromium DOM in ${identifier} over the Chrome DevTools Protocol; `
        + "the browser's own UI (address bar, tabs) is native and not part of the page"
    };
  }

  async openBrowser(url: string): Promise<void> {
    const identifier = this.browserPackage();
    // `-p` restricts the VIEW intent to this package, so a device with several
    // browsers installed cannot answer with a chooser or the wrong one.
    await this.adb([
      'shell', 'am', 'start',
      '-a', 'android.intent.action.VIEW',
      '-d', url,
      '-p', identifier
    ]);

    await this.assertBrowserPastFirstRun(identifier);
  }

  /**
   * Base URL of the browser's forwarded DevTools HTTP endpoint.
   *
   * Separate from the WebView sockets on purpose: a device can expose both, and
   * tab lifecycle belongs to the browser's socket only.
   */
  private async browserDevtoolsUrl(): Promise<string | undefined> {
    const sockets = parseAndroidWebViewSockets(
      await this.adbText(['shell', 'cat', '/proc/net/unix']).catch(() => '')
    ).filter(isBrowserSocket);

    if (!sockets.length) {
      return undefined;
    }

    return `http://127.0.0.1:${await this.forwardWebView(sockets[0])}`;
  }

  async openBrowserTab(url: string): Promise<string | undefined> {
    const base = await this.browserDevtoolsUrl();
    if (!base) {
      return undefined;
    }

    // PUT, not GET: Chrome answers 405 to a GET here, which is easy to mistake
    // for "tab creation is unsupported" and was exactly the wrong conclusion.
    const created = await devtoolsRequest(`${base}/json/new?url=${encodeURIComponent(url)}`, 'PUT')
      .catch(() => undefined);

    if (!created) {
      return undefined;
    }

    try {
      return (JSON.parse(created) as { id?: string }).id;
    } catch {
      return undefined;
    }
  }

  async closeBrowserTab(id: string): Promise<void> {
    const base = await this.browserDevtoolsUrl();
    if (!base) {
      return;
    }

    await devtoolsRequest(`${base}/json/close/${encodeURIComponent(id)}`, 'GET').catch(() => undefined);
  }

  /**
   * Chrome opens no tab, and publishes no DevTools socket, until its first-run
   * flow is done — so a fresh emulator hangs on a welcome screen while the test
   * waits for a page that will never appear. Detected here so the failure names
   * the cause instead of timing out.
   */
  private async assertBrowserPastFirstRun(identifier: string): Promise<void> {
    const activity = await this.adbText(['shell', 'dumpsys', 'activity', 'activities'])
      .catch(() => '');

    if (!/FirstRunActivity|firstrun/i.test(activity)) {
      return;
    }

    throw new AsturError(
      'BROWSER_FIRST_RUN_PENDING',
      `${identifier} is showing its first-run screen, so it has no tab to drive. `
      + 'Open the browser once on this device and complete the welcome flow '
      + '(it is remembered per device/emulator image), then re-run.'
    );
  }

  async listContexts(): Promise<MobileContextInfo[]> {
    const sockets = parseAndroidWebViewSockets(await this.adbText(['shell', 'cat', '/proc/net/unix']));

    return [
      {
        id: 'native',
        type: 'native',
        title: 'Native'
      },
      ...sockets.map((socket) => ({
        id: socket,
        type: 'webview' as const,
        socket
      }))
    ];
  }

  async connectWebView(selector: WebViewSelector = {}): Promise<WebViewEndpoint> {
    const timeout = selector.timeout ?? this.capabilities.timeout;
    const startedAt = Date.now();
    let lastContexts: MobileContextInfo[] = [];

    while (Date.now() - startedAt <= timeout) {
      const sockets = parseAndroidWebViewSockets(await this.adbText(['shell', 'cat', '/proc/net/unix']).catch(() => ''));
      const candidates = orderSocketsForTarget(
        selector.id ? sockets.filter((socket) => socket === selector.id) : sockets,
        selector.target ?? 'webview'
      );

      for (const socket of candidates) {
        const port = await this.forwardWebView(socket);
        const cdpUrl = `http://127.0.0.1:${port}`;
        const targets = await readDevtoolsTargets(cdpUrl).catch((): DevtoolsTarget[] => []);

        if (!targets.length && matchesWebViewSelector({ id: socket, type: 'webview', socket }, selector)) {
          return {
            context: { id: socket, type: 'webview', socket },
            cdpUrl
          };
        }

        // DevTools lists targets oldest-first, so the newest match is the last
        // one. Reversing only when asked keeps in-app WebView behaviour byte for
        // byte what it was.
        const ordered = selector.newest ? [...targets].reverse() : targets;

        for (const target of ordered) {
          const context = webViewContextFromTarget(socket, target);
          lastContexts.push(context);

          if (matchesWebViewSelector(context, selector)) {
            return {
              context,
              cdpUrl
            };
          }
        }
      }

      await delay(500);
    }

    throw new AsturError('WEBVIEW_NOT_FOUND', 'No matching Android WebView context was available through DevTools.', {
      selector,
      contexts: lastContexts
    });
  }

  /**
   * Opens a raw CDP `Runtime.evaluate` transport into a WebView's DOM. This backs
   * {@link AsturDevice.webContext}: the engine-agnostic JS bridge runs over it, so
   * the Chromium WebView is driven without Playwright's element model — the same
   * code path the iOS WebKit transport will mirror.
   */
  async createWebEvaluator(selector: WebViewSelector = {}): Promise<WebEvaluator> {
    const endpoint = await this.connectWebView(selector);
    const targets = await readDevtoolsTargets(endpoint.cdpUrl).catch((): DevtoolsTarget[] => []);
    const target = targets.find((candidate) =>
      candidate.webSocketDebuggerUrl && (!endpoint.context.pageId || candidate.id === endpoint.context.pageId))
      ?? targets.find((candidate) => candidate.webSocketDebuggerUrl);

    if (!target?.webSocketDebuggerUrl) {
      throw new AsturError('WEBVIEW_NO_CDP_TARGET', 'The Android WebView exposed no inspectable DevTools page.', {
        selector,
        cdpUrl: endpoint.cdpUrl
      });
    }

    // The forwarded socket lives on 127.0.0.1:<port> (endpoint.cdpUrl); rewrite the
    // page's ws URL onto that host:port so it resolves regardless of the host the
    // WebView advertised.
    const base = new URL(endpoint.cdpUrl);
    const wsUrl = new URL(target.webSocketDebuggerUrl);
    wsUrl.host = base.host;
    wsUrl.protocol = 'ws:';

    const evaluator = new CdpWebEvaluator(wsUrl.toString());
    await evaluator.connect();
    return evaluator;
  }

  /**
   * The Metro dev server React Native dials out to. Astur connects to the same
   * address as a plain CDP client; it never stands in for Metro.
   */
  private get metroUrl(): string {
    return process.env.ASTUR_RN_DEV_SERVER ?? DEFAULT_METRO_URL;
  }

  /**
   * Attaches the React Native CDP Network observer once per session.
   *
   * Only reached on non-Flutter sessions — a Flutter app has no RN inspector,
   * and probing for one would charge every Flutter test an HTTP round trip.
   */
  private async resolveReactNativeNetwork(): Promise<ReactNativeNetworkObserver | undefined> {
    if (this.flutter) {
      return undefined;
    }
    if (this.reactNativeNetwork !== undefined) {
      // Wait for the subscription to come back after a relaunch. The app is
      // already up by the time anything asks, but its inspector page registers
      // only once the bundle has loaded, and traffic caused before then would
      // be missed rather than merely delayed.
      await this.reactNativeNetwork?.ensureLive();
      return this.reactNativeNetwork ?? undefined;
    }

    const observer = new ReactNativeNetworkObserver(
      this.metroUrl,
      this.capabilities.app?.packageName ?? this.capabilities.app?.bundleId
    );
    if (!(await observer.attach().catch(() => false))) {
      observer.dispose();
      this.reactNativeNetwork = null;
      return undefined;
    }
    this.reactNativeNetwork = observer;
    return observer;
  }

  async getNetworkCapabilities(): Promise<NetworkCapabilities> {
    const vm = this.flutter?.vm;
    if (!vm) {
      // Support is detected by connecting, never inferred from "this is React
      // Native": the reporter is compiled out of release builds, so the same
      // app supports observation or not depending on how it was built.
      if (await this.resolveReactNativeNetwork()) {
        return REACT_NATIVE_NETWORK_CAPABILITIES;
      }

      return {
        observe: false,
        intercept: false,
        transports: [],
        responseBodies: false,
        coverage:
          'No instrumented network layer on this Android session. React Native needs a debug build attached to '
          + `Metro (looked for a debuggable target on ${this.metroUrl}); native apps need the Astur in-app adapter`,
        adapterRequired: true
      };
    }

    // Detected at runtime, not inferred from "this is Flutter": the dart:io
    // profiler extensions are registered by the SDK and are not guaranteed to
    // be present in every build.
    if (!(await vm.supportsHttpProfiling().catch(() => false))) {
      return {
        ...FLUTTER_NETWORK_CAPABILITIES,
        observe: false,
        responseBodies: false,
        coverage: 'This Dart isolate did not register the dart:io HTTP profiler extensions'
      };
    }

    return FLUTTER_NETWORK_CAPABILITIES;
  }

  async getNetworkRequests(options?: NetworkRedactionOptions): Promise<NetworkRequestRecord[]> {
    const vm = this.flutter?.vm;
    if (!vm) {
      const reactNative = await this.resolveReactNativeNetwork();
      if (reactNative) {
        return reactNative.records(options);
      }

      throw new AsturError(
        'NETWORK_OBSERVATION_UNSUPPORTED',
        'Network observation on Android needs either a Flutter session (Dart VM service) or a React Native '
        + `debug build attached to Metro (none found on ${this.metroUrl}). Native apps need the Astur in-app adapter.`
      );
    }

    const resolved = resolveRedactionOptions(options);
    const records = toNetworkRecords(await vm.getHttpProfile(), resolved);

    // Bodies live on a per-request endpoint, so fetch them only for completed
    // exchanges and let one failure degrade a single record, not the batch.
    return Promise.all(records.map(async (record) => {
      if (record.status === undefined) {
        return record;
      }
      const detail = await vm.getHttpProfileRequest(record.id).catch(() => undefined);
      const body = (detail?.responseBody ?? (detail?.response as { body?: unknown } | undefined)?.body);
      return {
        ...record,
        ...applyBodyLimit(typeof body === 'string' ? body : undefined, resolved.maxBodyBytes)
      };
    }));
  }

  async clearNetworkRequests(): Promise<void> {
    const vm = this.flutter?.vm;
    if (!vm) {
      // Only clear an observer that already exists. Starting discovery here
      // would charge every native Android test an HTTP probe between specs, for
      // a session that will never observe anything.
      //
      // Awaited so that once this resolves the CDP subscription is live again
      // after the relaunch — otherwise the first traffic of each test races the
      // reconnect and is missed.
      await this.reactNativeNetwork?.clear();
      return;
    }
    // Enable on every clear, and never cache "already enabled".
    //
    // Two reasons. The profiler only records from the moment it is switched on,
    // so enabling at read time captures nothing — the traffic under test has
    // already happened. And the setting is scoped to the ISOLATE, not the
    // session: each test hot-restarts into a fresh isolate, which silently
    // drops it. Caching the flag made observation work for the first test and
    // quietly return nothing afterwards. One extra RPC per test is cheap;
    // silently empty results are not.
    this.networkObservationRequested = true;
    await vm.enableHttpProfiling().catch(() => undefined);
    await vm.clearHttpProfile().catch(() => undefined);
  }

  async getKeyboardState(): Promise<KeyboardState> {
    if (!this.flutterDrivesInteraction) {
      const command = await this.tryNativeCommand('keyboard.state');
      if (command.ok) {
        return command.result;
      }
    }

    const output = await this.adbText(['shell', 'dumpsys', 'window']);
    return parseAndroidKeyboardState(output);
  }

  async dismissKeyboard(): Promise<void> {
    // Never let the agent dismiss the IME on Flutter. Its Back press is exactly
    // the failure the VM-unfocus branch below exists to avoid: it pops the route
    // or backgrounds the task, the widget tree vanishes, and every later tree
    // read hangs until the VM service is disposed. Taps near the bottom of the
    // screen (a bottom nav bar) fall inside the IME bounds and trigger this via
    // preparePointerTargetForKeyboard, so it takes down ordinary navigation.
    if (!this.flutterDrivesInteraction) {
      const command = await this.tryNativeCommand('keyboard.dismiss');
      if (command.ok) {
        return;
      }
    }

    if (!(await this.getKeyboardState()).visible) {
      return;
    }

    // On the Flutter (no-agent) driver, dismiss the IME by clearing the Dart
    // primary focus over the VM service. A Back press is racy here: once the IME
    // has begun hiding it is no longer consumed by the keyboard and instead
    // reaches the app, popping the current route or backgrounding the task —
    // which makes the whole widget tree vanish from subsequent reads. Unfocusing
    // hides the keyboard with no navigation side effect, so the screen and its
    // fields stay exactly as they were.
    if (this.flutter?.vm) {
      await this.flutter.vm.unfocus().catch(() => undefined);
      await this.waitForKeyboardHidden();
      return;
    }

    await this.pressKey('BACK');
    await this.waitForKeyboardHidden();
  }

  /** Polls until the soft keyboard reports hidden, or a short deadline elapses. */
  private async waitForKeyboardHidden(): Promise<void> {
    const deadline = Date.now() + 1_500;
    while (Date.now() <= deadline) {
      if (!(await this.getKeyboardState()).visible) {
        return;
      }

      await delay(100);
    }
  }

  /**
   * Runs an agent element *action*. When it fails, the caller may retry it by
   * resolving the element and acting on its centre, but only when that cannot
   * do the action twice or contradict the agent.
   *
   * - The agent says it sent no input (`executed: false`): retrying is safe.
   *   `failure` is set on the result so the caller knows this is a retry of a
   *   failed agent action rather than a session without an agent.
   * - The agent waited for the element and gave a final answer (not found,
   *   disabled, ...): that answer is the result. Re-waiting on the host would
   *   double the time a wrong selector takes to fail, and tapping by
   *   coordinates would ignore the actionability check.
   * - Anything else may already have reached the app, so it is reported, not
   *   repeated. {@link tryNativeCommand} already throws for those.
   */
  private async tryNativeElementAction<M extends NativeAgentMethod>(
    method: M,
    params?: NativeAgentCommandParams<M>
  ): Promise<{ ok: true } | { ok: false; failure?: AsturError }> {
    let failure: AsturError | undefined;
    try {
      const command = await this.tryNativeCommand(method, params);
      if (command.ok || !command.failure) {
        return command.ok ? { ok: true } : { ok: false };
      }
      failure = command.failure;
    } catch (error) {
      const cause = agentErrorCause(error);
      if (!(error instanceof AsturError) || error.code !== 'ANDROID_AGENT_COMMAND_FAILED' || !cause || !agentSentNoInput(cause)) {
        throw error;
      }
      failure = cause;
    }

    if (FINAL_ELEMENT_ACTION_CODES.has(failure.code)) {
      throw agentCommandFailed(this.nativeAgent?.endpoint, method, failure);
    }

    return { ok: false, failure };
  }

  private async tryNativeCommand<M extends NativeAgentMethod>(
    method: M,
    params?: NativeAgentCommandParams<M>
  ): Promise<{ ok: true; result: NativeAgentCommandResponse<M> } | { ok: false; failure?: AsturError }> {
    if (!this.nativeAgent) {
      return { ok: false };
    }

    if (this.unsupportedAgentMethods.has(method)) {
      if (this.capabilities.agent.mode === 'required' || !allowsLegacyFallback(this.capabilities, 'unsupported')) {
        throw new AsturError(
          'ANDROID_AGENT_COMMAND_UNSUPPORTED',
          `Android native agent does not advertise support for ${method}.`,
          {
            endpoint: this.nativeAgent.endpoint,
            method,
            capabilities: this.nativeAgent.info.capabilities
          },
          { retryable: false }
        );
      }

      return { ok: false };
    }

    if (!this.nativeAgent.info.capabilities.includes(method)) {
      this.unsupportedAgentMethods.add(method);

      if (this.capabilities.agent.mode === 'required' || !allowsLegacyFallback(this.capabilities, 'unsupported')) {
        throw new AsturError(
          'ANDROID_AGENT_COMMAND_UNSUPPORTED',
          `Android native agent does not advertise support for ${method}.`,
          {
            endpoint: this.nativeAgent.endpoint,
            method,
            capabilities: this.nativeAgent.info.capabilities
          },
          { retryable: false }
        );
      }

      return { ok: false };
    }

    try {
      const result = await this.nativeAgent.command(method, params);
      return {
        ok: true,
        result
      };
    } catch (error) {
      if (isAgentCommandUnsupported(error)) {
        this.unsupportedAgentMethods.add(method);
        if (allowsLegacyFallback(this.capabilities, 'unsupported')) {
          return { ok: false };
        }

        throw new AsturError(
          'ANDROID_AGENT_COMMAND_UNSUPPORTED',
          `Android native agent does not support ${method}.`,
          {
            endpoint: this.nativeAgent.endpoint,
            method,
            cause: error
          },
          { retryable: false }
        );
      }

      if (isAgentRefusedBeforeRunning(error)) {
        // A known outcome: nothing ran. It is still not a reason to reach for
        // coordinates or adb, because the agent refused on purpose (bad token,
        // expired budget, malformed request) and any other route would too.
        throw new AsturError(
          'ANDROID_AGENT_COMMAND_REJECTED',
          `Android native agent refused ${method} before running it: ${(error as AsturError).message}`,
          {
            endpoint: this.nativeAgent.endpoint,
            method,
            cause: error
          },
          // A spent deadline is the only refusal a fresh attempt can get past.
          { retryable: (error as AsturError).code === 'DEADLINE_EXCEEDED' }
        );
      }

      if (isAgentCommandFailure(error)) {
        // An action that failed after it may have sent input is never done
        // again, by any route: a second tap or a second round of typing is
        // worse than a failed step.
        if (!READ_ONLY_AGENT_METHODS.has(method) && !agentSentNoInput(error as AsturError)) {
          throw agentCommandFailed(this.nativeAgent.endpoint, method, error as AsturError, { mayHaveActed: true });
        }

        if (allowsLegacyFallback(this.capabilities, 'failure')) {
          return { ok: false, failure: error as AsturError };
        }

        throw agentCommandFailed(this.nativeAgent.endpoint, method, error as AsturError);
      }

      // No clean answer came back: the request may or may not have run on the
      // device. Only a policy that allows it moves the rest of the session to
      // the legacy path; otherwise the agent stays in charge and the next
      // command tries it again instead of quietly switching to adb.
      const endpoint = this.nativeAgent.endpoint;
      const fallbackAllowed = allowsLegacyFallback(this.capabilities, 'failure');
      if (fallbackAllowed) {
        this.nativeAgent = undefined;
      }

      if (!READ_ONLY_AGENT_METHODS.has(method)) {
        throw new AsturError(
          'ANDROID_AGENT_OUTCOME_UNKNOWN',
          `Android native agent command ${method} was sent, but no complete response came back, so it may or may not have run. Astur does not repeat it: performing an action twice is worse than failing.`,
          {
            endpoint,
            method,
            cause: error
          },
          { retryable: false }
        );
      }

      if (!fallbackAllowed) {
        throw new AsturError(
          'ANDROID_AGENT_COMMAND_FAILED',
          `Android native agent command ${method} failed.`,
          {
            endpoint,
            method,
            cause: error
          }
        );
      }

      return { ok: false };
    }
  }

  private adb(args: readonly string[], maxBuffer?: number) {
    return run(this.adbPath, ['-s', this.deviceInfo.id, ...args], maxBuffer);
  }

  private adbText(args: readonly string[]) {
    return runText(this.adbPath, ['-s', this.deviceInfo.id, ...args]);
  }

  private async forwardWebView(socket: string): Promise<number> {
    const output = await this.adbText(['forward', 'tcp:0', `localabstract:${socket}`]);
    const port = Number(output.trim());

    if (!Number.isInteger(port) || port <= 0) {
      throw new AsturError('WEBVIEW_FORWARD_FAILED', `ADB did not return a TCP port for ${socket}.`, { output });
    }

    this.forwardedWebViewPorts.add(port);
    return port;
  }

  private resolvePackageName(app: AppUnderTest | undefined = this.capabilities.app): string {
    const packageName = app?.packageName ?? app?.bundleId;
    if (!packageName) {
      throw new AsturError('ANDROID_PACKAGE_REQUIRED', 'Android app management requires app.packageName.');
    }

    return packageName;
  }
}

export function parseAdbDevices(output: string): DeviceInfo[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('List of devices'))
    .map((line) => {
      const [id, stateRaw, ...details] = line.split(/\s+/);
      const detailMap = parseDetailTokens(details);
      const model = detailMap.model?.replaceAll('_', ' ');

      return {
        id,
        name: model ?? id,
        platform: 'android' as const,
        kind: id.startsWith('emulator-') ? ('emulator' as const) : ('real' as const),
        state: normalizeAdbState(stateRaw),
        model,
        raw: line
      };
    });
}

export function parseAaptBadging(output: string): AndroidApkMetadata {
  const packageName = output.match(/package: name='([^']+)'/)?.[1];
  if (!packageName) {
    throw new AsturError('APK_PACKAGE_NOT_FOUND', 'Could not find package name in APK badging output.');
  }

  return {
    packageName,
    launchActivity: output.match(/launchable-activity: name='([^']+)'/)?.[1],
    versionName: output.match(/versionName='([^']+)'/)?.[1]
  };
}

export function parseAndroidKeyboardState(output: string): KeyboardState {
  const imeSource = output.match(/InsetsSource id=.*? type=ime .*?(?=\n)/);
  const imeSourceLine = imeSource?.[0];

  if (imeSourceLine) {
    // The IME's own insets source is authoritative, so nothing else in the dump
    // gets a vote. `mImeShowing=true` appears elsewhere and lingers after the
    // keyboard is gone; trusting it reported a keyboard that is not on screen,
    // and a falsely-visible keyboard is expensive: callers respond by
    // dismissing it, which presses Back, which navigates the app instead.
    if (!/\bvisible=true\b/.test(imeSourceLine)) {
      return { visible: false };
    }

    const visibleFrame = imeSourceLine.match(/visibleFrame=(\[[^\]]+\]\[[^\]]+\])/);
    const frame = imeSourceLine.match(/\bframe=(\[[^\]]+\]\[[^\]]+\])/);
    const bounds = parseAndroidWindowBounds(visibleFrame?.[1]) ?? parseAndroidWindowBounds(frame?.[1]);

    // A collapsed frame is how a hidden IME reports itself — `[0,2424][1080,2424]`
    // is zero-height at the bottom edge, not a keyboard covering that row.
    if (!bounds || bounds.height <= 0) {
      return { visible: false };
    }

    return { visible: true, bounds };
  }

  if (!/\bmImeShowing=true\b/.test(output)) {
    return { visible: false };
  }

  const sourceFrame = output.match(/mSourceFrame=Rect\((\d+),\s*(\d+)\s*-\s*(\d+),\s*(\d+)\)/);
  const bounds = sourceFrame
    ? rectToBounds(Number(sourceFrame[1]), Number(sourceFrame[2]), Number(sourceFrame[3]), Number(sourceFrame[4]))
    : undefined;

  return bounds && bounds.height > 0 ? { visible: true, bounds } : { visible: true };
}

function androidOrientationForRotation(rotation: number): DeviceOrientation {
  switch (rotation) {
    case 1:
      return 'landscape-left';
    case 2:
      return 'portrait-upside-down';
    case 3:
      return 'landscape-right';
    default:
      return 'portrait';
  }
}

/** `pm list packages` prints one `package:<name>` per line, unordered. */
export function parseAndroidPackageList(output: string, system: boolean): InstalledApp[] {
  const identifiers = new Set<string>();

  for (const line of output.split(/\r?\n/)) {
    const match = /^package:(\S+)$/.exec(line.trim());
    if (match) {
      identifiers.add(match[1]);
    }
  }

  return [...identifiers]
    .sort()
    .map((identifier) => (system ? { identifier, system: true } : { identifier }));
}

/**
 * Foreground app from a `dumpsys` dump.
 *
 * Both `mCurrentFocus` and `mResumedActivity` carry `package/activity`, and
 * which one is present varies by Android version — so match the shape rather
 * than the key. The focused *window* is checked first because a dialog or an
 * IME can sit above the resumed activity, and the window is what the user is
 * actually looking at.
 */
export function parseAndroidForegroundApp(output: string): ForegroundApp | undefined {
  const patterns = [
    /mCurrentFocus=Window\{[^}]*\s([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)\}/,
    /mFocusedApp=.*?\s([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/,
    /mResumedActivity:.*?\s([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(output);
    if (match) {
      const [, identifier, activity] = match;
      return { identifier, activity: activity.startsWith('.') ? `${identifier}${activity}` : activity };
    }
  }

  return undefined;
}

export function parseAndroidLockState(output: string): boolean {
  return /\bshowing=true\b/.test(output)
    || /\bmDreamingLockscreen=true\b/.test(output)
    || /\bmInputRestricted=true\b/.test(output)
    || /\bmAwake=false\b/.test(output)
    || /\bmScreenOn(?:Early|Fully)?=false\b/.test(output);
}

export function parseAndroidWebViewSockets(output: string): string[] {
  const sockets = new Set<string>();
  const pattern = /@?((?:webview|chrome|content_shell)_devtools_remote(?:_[A-Za-z0-9_.-]+)?)/g;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(output)) !== null) {
    sockets.add(match[1]);
  }

  return [...sockets].sort();
}

export function parseAndroidLs(output: string, remotePath: string): DeviceFileEntry[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('total '))
    .map((line) => parseAndroidLsLine(line, remotePath))
    .filter((entry): entry is DeviceFileEntry => Boolean(entry));
}

function webViewContextFromTarget(socket: string, target: DevtoolsTarget): MobileContextInfo {
  return {
    id: target.id ? `${socket}:${target.id}` : socket,
    type: 'webview',
    title: target.title,
    url: target.url,
    socket,
    pageId: target.id
  };
}

/** True for the browser's own debugging socket, as opposed to an app WebView's. */
export function isBrowserSocket(socket: string): boolean {
  return socket.startsWith('chrome_devtools_remote');
}

/**
 * Puts the sockets the caller actually wants first.
 *
 * Both kinds can be present at once — a suite that drives an app WebView while
 * Chrome happens to be open — and they sort alphabetically, which silently puts
 * the browser first. Neither is filtered out, because a device may name its
 * WebView socket in a way this cannot predict; only the order changes.
 */
export function orderSocketsForTarget(sockets: string[], target: 'webview' | 'browser'): string[] {
  const wanted = (socket: string) => isBrowserSocket(socket) === (target === 'browser');
  return [...sockets].sort((left, right) => Number(wanted(right)) - Number(wanted(left)));
}

function matchesWebViewSelector(context: MobileContextInfo, selector: WebViewSelector): boolean {
  if (selector.id && selector.id !== context.id && selector.id !== context.socket && selector.id !== context.pageId) {
    return false;
  }

  if (selector.packageName && selector.packageName !== context.packageName) {
    return false;
  }

  if (selector.title && !matchesText(context.title, selector.title)) {
    return false;
  }

  if (selector.url && !matchesText(context.url, selector.url)) {
    return false;
  }

  return true;
}

function matchesText(actual: string | undefined, expected: string | RegExp): boolean {
  if (!actual) {
    return false;
  }

  return expected instanceof RegExp ? expected.test(actual) : actual.includes(expected);
}

/** Minimal HTTP call against Chrome's DevTools endpoint. */
function devtoolsRequest(url: string, method: 'GET' | 'PUT'): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) {
          resolve(body);
          return;
        }
        reject(new AsturError('BROWSER_DEVTOOLS_REQUEST_FAILED', `${method} ${url} responded ${response.statusCode}.`, { body }));
      });
    });

    request.on('error', reject);
    request.setTimeout(5_000, () => request.destroy(new Error(`${method} ${url} timed out.`)));
    request.end();
  });
}

function readDevtoolsTargets(cdpUrl: string): Promise<DevtoolsTarget[]> {
  return new Promise((resolve, reject) => {
    const request = httpGet(`${cdpUrl}/json/list`, (response) => {
      const chunks: Buffer[] = [];

      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString('utf8');
          const parsed = JSON.parse(body) as DevtoolsTarget[];
          resolve(parsed.filter((target) => !target.type || target.type === 'page' || target.type === 'webview'));
        } catch (error) {
          reject(error);
        }
      });
    });

    request.on('error', reject);
    request.setTimeout(3_000, () => {
      request.destroy(new Error(`Timed out reading ${cdpUrl}/json/list`));
    });
  });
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

function isElementSelectorTarget(target: ElementDragTarget): target is { selector: ElementSelector } {
  return 'selector' in target;
}

function shouldAutoBoot(selector: DeviceSelector): boolean {
  return Boolean(selector.avd && selector.autoBoot !== false);
}

function resolveAndroidAgentArtifacts(): AndroidNativeAgentArtifacts | undefined {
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
async function removeStaleAgentForwards(adbPath: string, deviceId: string, devicePort: number): Promise<void> {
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

function resolveAndroidAgentRuntimeConfig(): {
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

async function shouldInstallAndroidAgent(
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
async function installedApkMatches(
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

function androidRotationForOrientation(orientation: DeviceOrientation): number {
  switch (orientation) {
    case 'portrait':
      return 0;
    case 'landscape':
    case 'landscape-left':
      return 1;
    case 'portrait-upside-down':
      return 2;
    case 'landscape-right':
      return 3;
  }
}

function normalizeAndroidPermission(permission: string): string {
  const value = permission.trim();
  if (value.includes('.')) {
    return value;
  }

  return `android.permission.${value.replace(/[\s-]+/g, '_').toUpperCase()}`;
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

function findFreePort(): Promise<number> {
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

async function waitForAndroidAgent(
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

function parseDetailTokens(tokens: string[]): Record<string, string> {
  const details: Record<string, string> = {};

  for (const token of tokens) {
    const index = token.indexOf(':');
    if (index > 0) {
      details[token.slice(0, index)] = token.slice(index + 1);
    }
  }

  return details;
}

function parseAndroidWindowBounds(value: string | undefined): Bounds | undefined {
  const match = value?.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if (!match) {
    return undefined;
  }

  return rectToBounds(Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4]));
}

function rectToBounds(left: number, top: number, right: number, bottom: number): Bounds | undefined {
  const width = right - left;
  const height = bottom - top;

  if (width <= 0 || height <= 0) {
    return undefined;
  }

  return {
    x: left,
    y: top,
    width,
    height
  };
}

function parseAndroidLsLine(line: string, remotePath: string): DeviceFileEntry | undefined {
  const parts = line.split(/\s+/);
  if (parts.length < 8) {
    return undefined;
  }

  const mode = parts[0];
  const size = Number(parts[4]);
  const name = parts.slice(7).join(' ');

  if (!name || name === '.' || name === '..') {
    return undefined;
  }

  return {
    name,
    path: joinRemotePath(remotePath, name),
    type: mode.startsWith('d') ? 'directory' : mode.startsWith('-') ? 'file' : 'other',
    size: Number.isFinite(size) ? size : undefined
  };
}

function joinRemotePath(remotePath: string, name: string): string {
  return `${remotePath.replace(/\/+$/, '')}/${name}`;
}

function waitForProcessExit(child: ChildProcess, timeout: number): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, timeout);

    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Escapes text for `adb shell input text`.
 *
 * `input text` is parsed by the device shell before `input` ever sees it, so a
 * bare string loses everything after the first space and a leading `-` is read
 * as a flag. Spaces become `%s` (what `input` itself decodes) and the rest is
 * single-quoted, with embedded quotes broken out the standard shell way.
 */
export function quoteAndroidInputText(text: string): string {
  const spaced = text.replace(/ /g, '%s');
  return `'${spaced.replace(/'/g, `'\\''`)}'`;
}

export function normalizeAndroidKey(key: string): string {
  const normalized = key.trim().toUpperCase().replace(/[\s-]+/g, '_');
  const aliases: Record<string, string> = {
    APP_SWITCH: 'KEYCODE_APP_SWITCH',
    BACK: 'KEYCODE_BACK',
    ENTER: 'KEYCODE_ENTER',
    HOME: 'KEYCODE_HOME',
    MENU: 'KEYCODE_MENU',
    POWER: 'KEYCODE_POWER',
    RECENT_APPS: 'KEYCODE_APP_SWITCH',
    RECENTS: 'KEYCODE_APP_SWITCH',
    SEARCH: 'KEYCODE_SEARCH',
    SLEEP: 'KEYCODE_SLEEP',
    TAB: 'KEYCODE_TAB',
    WAKEUP: 'KEYCODE_WAKEUP',
    VOLUME_DOWN: 'KEYCODE_VOLUME_DOWN',
    VOLUME_UP: 'KEYCODE_VOLUME_UP'
  };

  return aliases[normalized] ?? (normalized.startsWith('KEYCODE_') ? normalized : key);
}

function normalizeAdbState(state: string | undefined): DeviceInfo['state'] {
  if (state === 'device') {
    return 'online';
  }

  if (state === 'offline' || state === 'unauthorized') {
    return state;
  }

  return 'unknown';
}

function escapeAndroidInputText(value: string): string {
  return value.replaceAll('%', '%25').replace(/\s/g, '%s');
}

function firstLine(value: string): string {
  return value.split(/\r?\n/).find(Boolean) ?? value.trim();
}

function warnAndroidAgentFallback(message: string): void {
  if (process.env.ASTUR_ANDROID_AGENT_QUIET === '1') {
    return;
  }

  console.warn(`[astur/android] ${message}`);
}

/**
 * Agent commands that only observe. When one of these loses its response it
 * is safe to ask again, by any route; every other command changes the device
 * and must never be repeated after an unknown outcome.
 */
const READ_ONLY_AGENT_METHODS: ReadonlySet<NativeAgentMethod> = new Set<NativeAgentMethod>([
  'agent.ping',
  'tree.get',
  'element.find',
  'element.findAll',
  'element.findMany',
  'element.wait',
  'keyboard.state'
]);

function isAgentCommandUnsupported(error: unknown): boolean {
  if (!(error instanceof AsturError)) {
    return false;
  }

  return error.code === 'NOT_IMPLEMENTED' || error.code === 'UNKNOWN_COMMAND';
}

/**
 * The agent turned the request away before running it (bad token, malformed
 * request, the host's budget already spent). Any other route would be refused
 * for the same reason, so none is tried.
 */
const AGENT_REFUSAL_CODES: ReadonlySet<string> = new Set(['UNAUTHORIZED', 'BAD_REQUEST', 'DEADLINE_EXCEEDED']);

/**
 * Answers the agent gives about the element itself, after waiting for it
 * within the action's timeout. They are the result of the action: acting on
 * the element some other way would wait again for nothing, or act on an
 * element the agent found was not actionable. None of them is reached after
 * input was sent.
 */
const FINAL_ELEMENT_ACTION_CODES: ReadonlySet<string> = new Set([
  'ELEMENT_NOT_FOUND',
  'ELEMENT_NOT_VISIBLE',
  'ELEMENT_DISABLED',
  'ELEMENT_UNSTABLE',
  'ELEMENT_NOT_HITTABLE',
  'INVALID_SELECTOR',
  'INVALID_PARAMS'
]);

function isAgentRefusedBeforeRunning(error: unknown): boolean {
  return error instanceof AsturError
    && agentExecuted(error) === false
    && AGENT_REFUSAL_CODES.has(error.code);
}

function agentExecuted(error: AsturError): boolean | undefined {
  return (error.details as { executed?: boolean } | undefined)?.executed;
}

/**
 * Whether the agent's failure guarantees nothing reached the app. Agents built
 * before `executed` was reported leave it out; for those only the final element
 * answers, which come before any input, count.
 */
function agentSentNoInput(error: AsturError): boolean {
  return agentExecuted(error) === false || FINAL_ELEMENT_ACTION_CODES.has(error.code);
}

function agentErrorCause(error: unknown): AsturError | undefined {
  const cause = error instanceof AsturError
    ? (error.details as { cause?: unknown } | undefined)?.cause
    : undefined;
  return cause instanceof AsturError ? cause : undefined;
}

function agentCommandFailed(
  endpoint: string | undefined,
  method: NativeAgentMethod,
  cause: AsturError,
  options: { mayHaveActed?: boolean } = {}
): AsturError {
  const reason = `${cause.code}: ${cause.message}`;
  return new AsturError(
    'ANDROID_AGENT_COMMAND_FAILED',
    options.mayHaveActed
      ? `Android native agent command ${method} failed (${reason}) after it may already have reached the app, so Astur does not repeat it.`
      : `Android native agent command ${method} failed: ${reason}`,
    {
      endpoint,
      method,
      executed: agentExecuted(cause),
      cause
    },
    { retryable: !options.mayHaveActed }
  );
}

function isAgentCommandFailure(error: unknown): boolean {
  if (!(error instanceof AsturError)) {
    return false;
  }

  return !isAgentTransportFailure(error);
}

function isAgentTransportFailure(error: AsturError): boolean {
  return error.code.startsWith('AGENT_') && !isAgentCommandUnsupported(error);
}

function allowsLegacyFallback(
  capabilities: NormalizedCapabilities,
  reason: 'unsupported' | 'failure'
): boolean {
  if (capabilities.agent.mode === 'required') {
    return false;
  }

  switch (capabilities.agent.legacyFallback) {
    case 'never':
      return false;
    case 'on-unsupported-command':
      return reason === 'unsupported';
    case 'on-agent-failure':
      return true;
  }
}

/** Internals exercised directly by the unit tests. Not part of the public API. */
export const __testing = {
  stopAndroidAgentsLeftRunning
};
