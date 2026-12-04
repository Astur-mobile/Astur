import { existsSync } from 'node:fs';
import { type ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';
import type {
  DeviceInfo,
  DeviceSelector,
  DoctorCheck,
  NativeAgentInfo,
  NormalizedCapabilities
} from '@astur-mobile/protocol';
import {
  AsturError,
  connectNativeAgentClient,
  delay,
  isBrowserOnlySession,
  type PlatformDriver,
  type PlatformSession
} from '@astur-mobile/core';
import { IosAgentBridge } from './agentBridge.js';
import { run, runText, spawnCommand } from './command.js';
import { isFlutterAppBundle } from './flutterDetect.js';
import {
  resolveDefaultIosAgentProject,
  inferIosDevelopmentTeam,
  resolveIosAgentRuntimeConfig,
  iosAgentDerivedDataRoot,
  pathSafeName,
  iosAgentSourceStamp,
  pruneStaleIosAgentDerivedData,
  parsePositiveInteger,
  resolveIosAgentBridgeHosts,
  bundledAgentBuildSettings,
  xcodebuildRealDeviceSigningArgs,
  redact,
  isIosDevelopmentTeamMissing,
  isIosKeychainOrSigningPrompt,
  isIosAppSignatureNotTrusted
} from './agentBuild.js';
import {
  selectDevice,
  withoutSimulators,
  parseSimctlDevices,
  parseDevicectlDevices,
  runDevicectlJson,
  parseXcdeviceDevices
} from './devices.js';
import { resolveIosAppMetadata, IosSession, ensureIosAppInstalled } from './session.js';
import {
  IosNativeAgentRuntime,
  reapStaleIosAgentSessions,
  createBoundedOutputCapture,
  trackIosAgentProcess,
  waitForChildExit,
  formatExitStatus,
  terminateChildProcess
} from './agentProcess.js';
import { allowsLegacyFallback } from './agentFailures.js';
export {
  iosAgentSourceStamp,
  iosAgentDerivedDataRoot,
  pruneStaleIosAgentDerivedData
} from './agentBuild.js';
export {
  parseSimctlDevices,
  parseXcdeviceDevices,
  parseDevicectlDevices,
  parseSimctlAppList
} from './devices.js';

export interface IosDriverOptions {
  xcrunPath?: string;
  xcodebuildPath?: string;
}

/**
 * ios-webkit-debug-proxy is what bridges WebKit's inspector to a CDP-like
 * transport. Without it there is no DOM on iOS — for a browser target *or* an
 * in-app WKWebView — so it is worth reporting before a suite discovers it.
 */
async function iwdpDoctorCheck(): Promise<DoctorCheck> {
  const binary = process.env.ASTUR_IWDP_PATH ?? 'ios_webkit_debug_proxy';
  const found = await runText(binary, ['--help']).then(() => true).catch(() => false);

  return {
    id: 'ios.browser',
    label: 'iOS browser / WebView DOM',
    status: found ? 'pass' : 'warn',
    message: found
      ? `${binary} is available; device.browser and device.webContext can drive Safari and WKWebViews.`
      : `${binary} was not found, so DOM automation is unavailable on iOS.`,
    fix: found ? undefined : 'brew install ios-webkit-debug-proxy (v1.9+ for simulator support).'
  };
}

export function createIosDriver(options: IosDriverOptions = {}): IosDriver {
  return new IosDriver(options);
}

export class IosDriver implements PlatformDriver {
  readonly platform = 'ios' as const;
  private readonly xcrunPath: string;
  private readonly xcodebuildPath: string;

  constructor(options: IosDriverOptions = {}) {
    this.xcrunPath = options.xcrunPath ?? process.env.ASTUR_XCRUN ?? 'xcrun';
    this.xcodebuildPath = options.xcodebuildPath ?? process.env.ASTUR_XCODEBUILD ?? 'xcodebuild';
  }

  async doctor(): Promise<DoctorCheck[]> {
    const agentProjectPath = resolveDefaultIosAgentProject();

    const [versionResult, simulatorsResult, realDevicesResult] = await Promise.allSettled([
      runText(this.xcodebuildPath, ['-version']),
      this.listSimulators(),
      this.listConnectedDevices()
    ]);

    const checks: DoctorCheck[] = [];

    if (versionResult.status === 'fulfilled') {
      checks.push({
        id: 'ios.xcodebuild',
        label: 'Xcode',
        status: 'pass',
        message: firstLine(versionResult.value)
      });
    } else {
      checks.push({
        id: 'ios.xcodebuild',
        label: 'Xcode',
        status: 'fail',
        message: versionResult.reason instanceof Error ? versionResult.reason.message : String(versionResult.reason),
        fix: 'Install Xcode and run xcode-select so xcodebuild is available.'
      });
    }

    if (simulatorsResult.status === 'fulfilled') {
      const devices = simulatorsResult.value;
      checks.push({
        id: 'ios.simulators',
        label: 'iOS simulators',
        status: devices.length ? 'pass' : 'warn',
        message: devices.length ? `${devices.length} simulator(s) available.` : 'No iOS simulators were found.',
        fix: devices.length ? undefined : 'Install an iOS simulator runtime from Xcode settings.'
      });
    } else {
      checks.push({
        id: 'ios.simulators',
        label: 'iOS simulators',
        status: 'fail',
        message: simulatorsResult.reason instanceof Error ? simulatorsResult.reason.message : String(simulatorsResult.reason)
      });
    }

    if (realDevicesResult.status === 'fulfilled') {
      const devices = realDevicesResult.value;
      const hasRealDevice = devices.some((device) => device.kind === 'real' && device.state === 'online');
      checks.push({
        id: 'ios.real-devices',
        label: 'iOS real devices',
        status: hasRealDevice ? 'pass' : 'warn',
        message: hasRealDevice ? `${devices.length} connected iOS device(s) available.` : 'No connected iOS real devices were found.',
        fix: hasRealDevice
          ? undefined
          : 'Connect a trusted iPhone or iPad with Developer Mode enabled, then run xcrun devicectl list devices.'
      });

      if (hasRealDevice) {
        const inferredTeam = process.env.ASTUR_IOS_DEVELOPMENT_TEAM
          ?? inferIosDevelopmentTeam(agentProjectPath);
        checks.push({
          id: 'ios.real-device-signing',
          label: 'iOS real-device signing',
          status: inferredTeam ? 'pass' : 'warn',
          message: inferredTeam
            ? `Development team ${inferredTeam} is configured.`
            : 'No development team was found for real-device XCUITest signing.',
          fix: inferredTeam
            ? undefined
            : 'Set ASTUR_IOS_DEVELOPMENT_TEAM or select a development team in agents/ios-xctest-agent so Astur can sign the bundled XCUITest runner.'
        });
      }
    } else {
      checks.push({
        id: 'ios.real-devices',
        label: 'iOS real devices',
        status: 'warn',
        message: realDevicesResult.reason instanceof Error ? realDevicesResult.reason.message : String(realDevicesResult.reason),
        fix: 'Run xcrun devicectl list devices and confirm the device is trusted, unlocked, and in Developer Mode.'
      });
    }

    const agentProjectAvailable = existsSync(join(agentProjectPath, 'project.pbxproj'));
    checks.push({
      id: 'ios.xctest-agent',
      label: 'XCUITest agent',
      status: agentProjectAvailable ? 'pass' : 'warn',
      message: agentProjectAvailable
        ? 'Bundled Swift XCUITest agent project is available.'
        : 'Native iOS element automation requires the bundled Swift XCUITest agent project.',
      fix: agentProjectAvailable
        ? undefined
        : 'Keep agents/ios-xctest-agent available when running from source or install the published @astur-mobile/ios package assets.'
    });

    // Safari is always present on iOS, so the useful check is the transport the
    // DOM rides on rather than the browser itself.
    checks.push(await iwdpDoctorCheck());

    return checks;
  }

  /** The device `createSession` would open for `selector`, found without touching it. */
  async findDevice(selector: DeviceSelector): Promise<DeviceInfo | undefined> {
    return selectDevice(await this.listDevicesForSelector(selector), selector);
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const [realDevices, simulators] = await Promise.all([
      this.listConnectedDevices().catch(() => []),
      this.listSimulators().catch(() => [])
    ]);

    return [...withoutSimulators(realDevices, simulators), ...simulators];
  }

  private async listDevicesForSelector(selector: DeviceSelector): Promise<DeviceInfo[]> {
    if (selector.kind === 'real') {
      const [realDevices, simulators] = await Promise.all([
        this.listConnectedDevices(),
        this.listSimulators().catch(() => [])
      ]);
      return withoutSimulators(realDevices, simulators);
    }

    if (selector.kind === 'simulator') {
      return this.listSimulators();
    }

    return this.listDevices();
  }

  private async listSimulators(): Promise<DeviceInfo[]> {
    const output = await runText(this.xcrunPath, ['simctl', 'list', 'devices', 'available', '--json']);
    return parseSimctlDevices(output);
  }

  private async listConnectedDevices(): Promise<DeviceInfo[]> {
    try {
      return parseDevicectlDevices(await runDevicectlJson(this.xcrunPath, ['list', 'devices']));
    } catch {
      const output = await runText(this.xcrunPath, ['xcdevice', 'list']);
      return parseXcdeviceDevices(output);
    }
  }

  async createSession(capabilities: NormalizedCapabilities): Promise<PlatformSession> {
    if (capabilities.device.cloud) {
      throw new AsturError(
        'CLOUD_PROVIDER_NOT_IMPLEMENTED',
        'Cloud devices (device.cloud) are not supported yet. Use a local iOS simulator or a real device.',
        { cloud: capabilities.device.cloud }
      );
    }

    const resolvedCapabilities = await resolveIosAppMetadata(capabilities);
    const devices = await this.listDevicesForSelector(resolvedCapabilities.device);
    const device = selectDevice(devices, resolvedCapabilities.device);

    if (!device) {
      throw new AsturError('DEVICE_NOT_FOUND', 'No matching iOS device was found.', {
        selector: resolvedCapabilities.device,
        devices
      });
    }

    const readyDevice = await this.ensureDeviceReady(device, resolvedCapabilities.device);
    const preAgentSession = new IosSession(this.xcrunPath, readyDevice, resolvedCapabilities);
    if (!isBrowserOnlySession(resolvedCapabilities)) {
      await ensureIosAppInstalled(preAgentSession, resolvedCapabilities);
    }

    const nativeAgent = await this.resolveNativeAgent(resolvedCapabilities, readyDevice);
    // Read from the bundle on disk, because iOS exposes no runtime signal for
    // it — a Flutter app and a React Native one look identical to XCUITest.
    const renderer = await isFlutterAppBundle(resolvedCapabilities.app?.path)
      ? 'flutter' as const
      : undefined;

    return new IosSession(this.xcrunPath, readyDevice, resolvedCapabilities, nativeAgent, renderer);
  }

  private async ensureDeviceReady(device: DeviceInfo, selector: DeviceSelector): Promise<DeviceInfo> {
    if (device.kind !== 'simulator') {
      if (device.state === 'online') {
        return device;
      }

      throw new AsturError('DEVICE_NOT_READY', 'Selected iOS real device is not online.', { device, selector });
    }

    if (device.state === 'booted') {
      return device;
    }

    if (device.state !== 'shutdown') {
      throw new AsturError('DEVICE_NOT_READY', 'Selected iOS simulator is not booted or bootable.', { device, selector });
    }

    if (selector.autoBoot === false) {
      throw new AsturError('DEVICE_NOT_READY', 'Selected iOS simulator is shutdown and autoBoot is disabled.', {
        device,
        selector
      });
    }

    await run(this.xcrunPath, ['simctl', 'boot', device.id]).catch((error) => {
      if (!String(error).includes('Unable to boot device in current state: Booted')) {
        throw new AsturError('IOS_SIMULATOR_BOOT_FAILED', 'Failed to boot selected iOS simulator.', {
          device,
          selector,
          cause: error
        });
      }
    });
    await run(this.xcrunPath, ['simctl', 'bootstatus', device.id, '-b']);

    return {
      ...device,
      state: 'booted'
    };
  }

  private async resolveNativeAgent(
    capabilities: NormalizedCapabilities,
    device: DeviceInfo
  ): Promise<IosNativeAgentRuntime | undefined> {
    if (capabilities.agent.mode === 'off') {
      return undefined;
    }

    // A browser-only session drives the DOM, not the native tree, and has no app
    // under test for the agent to bind to. Requiring a buildable XCUITest agent
    // there would make "open a web page" depend on Xcode signing for no benefit,
    // so the agent becomes best-effort: present, native locators work too;
    // absent, the session is DOM-only rather than dead.
    if (isBrowserOnlySession(capabilities)) {
      return this.tryBootstrapBundledNativeAgent(capabilities, device).catch(() => undefined);
    }

    const endpoint = capabilities.agent.endpoint ?? process.env.ASTUR_IOS_AGENT_ENDPOINT;
    if (!endpoint) {
      const runtime = await this.tryBootstrapBundledNativeAgent(capabilities, device);
      if (runtime) {
        return runtime;
      }

      if (capabilities.agent.mode === 'required' || !allowsLegacyFallback(capabilities, 'failure')) {
        throw new AsturError(
          'IOS_XCTEST_AGENT_ENDPOINT_REQUIRED',
          'iOS native-agent mode is required, but no endpoint or buildable XCUITest agent project was available. Set use.astur.agent.endpoint, ASTUR_IOS_AGENT_ENDPOINT, or keep agents/ios-xctest-agent available.'
        );
      }

      return undefined;
    }

    try {
      const client = await connectNativeAgentClient({
        endpoint,
        platform: 'ios',
        handshakeTimeout: capabilities.agent.launchTimeout,
        commandTimeout: capabilities.agent.commandTimeout
      });

      return {
        client,
        endpoint
      };
    } catch (error) {
      if (capabilities.agent.mode === 'required' || !allowsLegacyFallback(capabilities, 'failure')) {
        throw new AsturError(
          'IOS_XCTEST_AGENT_CONNECT_FAILED',
          `Failed to connect to iOS native agent at ${endpoint}.`,
          {
            endpoint,
            cause: error
          }
        );
      }

      return undefined;
    }
  }

  private async tryBootstrapBundledNativeAgent(
    capabilities: NormalizedCapabilities,
    device: DeviceInfo
  ): Promise<IosNativeAgentRuntime | undefined> {
    if (!capabilities.agent.install || !['simulator', 'real'].includes(device.kind)) {
      return undefined;
    }

    const app = capabilities.app;
    const bundleId = app?.bundleId ?? app?.packageName;
    if (!bundleId) {
      return undefined;
    }

    const config = resolveIosAgentRuntimeConfig();
    if (!existsSync(config.projectPath)) {
      return undefined;
    }

    // Clear any XCUITest agent session left behind by a previous run that was
    // killed before it could clean up — otherwise it keeps the device busy and
    // contends with the new session (e.g. a wedged simctl/screenshot path).
    await reapStaleIosAgentSessions(config.projectPath, device.id);

    const launchTimeout = Math.max(capabilities.agent.launchTimeout, defaultBundledIosAgentLaunchTimeoutMs);
    const managedDerivedData = !config.derivedDataPath;
    const derivedDataPath = config.derivedDataPath ?? join(
      iosAgentDerivedDataRoot(),
      `${pathSafeName(device.id)}-${iosAgentSourceStamp(config.projectPath)}`
    );
    if (managedDerivedData) {
      // Each agent source version builds into its own DerivedData directory keyed
      // by source stamp. Drop the directories from previous versions for this
      // device so they do not pile up — one full Xcode build each — and exhaust
      // the disk over many runs (especially while the bundled agent is edited).
      await pruneStaleIosAgentDerivedData(device.id, derivedDataPath);
    }
    const attempts = parsePositiveInteger(process.env.ASTUR_IOS_AGENT_START_ATTEMPTS)
      ?? (device.kind === 'real' ? 1 : 2);
    let lastFailure: {
      error: unknown;
      endpoint?: string;
      hostPort?: number;
      xcodebuildOutput?: string;
    } | undefined;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const bridgeHosts = resolveIosAgentBridgeHosts(device, config);
      const hostPort = config.hostPort ?? await findFreePort(bridgeHosts.bindHost);
      const bridge = await IosAgentBridge.start(
        hostPort,
        capabilities.agent.commandTimeout,
        bridgeHosts
      );
      const endpoint = bridge.agentEndpoint;
      let agentProcess: ChildProcess | undefined;
      const output = createBoundedOutputCapture();
      const agentSettings = bundledAgentBuildSettings({
        projectPath: config.projectPath,
        bundleId,
        bridgeUrl: endpoint,
        bridgeToken: bridge.token
      });

      try {
        agentProcess = spawnCommand(this.xcodebuildPath, [
          'test',
          ...xcodebuildRealDeviceSigningArgs(device, config),
          '-project',
          config.projectPath,
          '-scheme',
          config.scheme,
          '-destination',
          `id=${device.id}`,
          '-derivedDataPath',
          derivedDataPath,
          '-only-testing:AsturIOSAgentUITests/AsturAgentUITests/testAgentServer',
          ...Object.entries(agentSettings).map(([key, value]) => `${key}=${value}`)
        ], {
          stdio: ['ignore', 'pipe', 'pipe'],
          // Own process group so teardown can group-signal xcodebuild together
          // with the XCUITest runner it spawns, instead of leaking a session
          // that keeps the simulator/device busy.
          detached: true,
          env: { ...process.env, ...agentSettings }
        });
        trackIosAgentProcess(agentProcess);
        output.attach(agentProcess);

        // When registration wins this race, abort the exit watcher so it
        // detaches its exit/error listeners instead of leaking them on the
        // long-lived agent process.
        const exitWatch = new AbortController();
        const exitGuard = waitForChildExit(agentProcess, undefined, exitWatch.signal).then(({ code, signal }) => {
          // Registration won the race and aborted us — the resolve was the
          // abort sentinel, not a real exit, so don't fail the attempt.
          if (exitWatch.signal.aborted) {
            return undefined;
          }
          throw new AsturError(
            'IOS_XCTEST_AGENT_PROCESS_EXITED',
            `iOS XCUITest agent process exited before registration (${formatExitStatus(code, signal)}).`,
            {
              device,
              endpoint,
              projectPath: config.projectPath,
              scheme: config.scheme,
              attempt,
              attempts,
              xcodebuildOutput: redact(output.text(), bridge.token)
            }
          );
        });
        let info: NativeAgentInfo;
        try {
          info = await Promise.race([bridge.waitForRegistration(launchTimeout), exitGuard]) as NativeAgentInfo;
        } finally {
          // Detaches the child exit/error listeners once we have a winner.
          exitWatch.abort();
        }
        const client = bridge.createClient(info);

        return {
          client,
          endpoint,
          bridge,
          hostPort,
          process: agentProcess
        };
      } catch (error) {
        // xcodebuild echoes its command-line build settings, token included.
        const xcodebuildOutput = redact(output.text(), bridge.token);
        lastFailure = {
          error,
          endpoint,
          hostPort,
          xcodebuildOutput
        };

        // After SIGINT xcodebuild still writes the result bundle that holds
        // the real failure. Killed sooner, the bundle cannot be opened.
        await terminateChildProcess(agentProcess, { graceMs: IOS_AGENT_START_FAILURE_GRACE_MS });
        await bridge.close().catch(() => undefined);

        const unrecoverableRealDeviceFailure = device.kind === 'real' && (
          isIosDevelopmentTeamMissing(xcodebuildOutput)
          || isIosKeychainOrSigningPrompt(xcodebuildOutput)
          || isIosAppSignatureNotTrusted(xcodebuildOutput)
        );
        if (attempt < attempts && !unrecoverableRealDeviceFailure) {
          await delay(500);
          continue;
        }

        break;
      }
    }

    if (capabilities.agent.mode === 'required' || !allowsLegacyFallback(capabilities, 'failure')) {
      if (device.kind === 'real' && isIosDevelopmentTeamMissing(lastFailure?.xcodebuildOutput)) {
        throw new AsturError(
          'IOS_DEVELOPMENT_TEAM_REQUIRED',
          'Real iOS device execution requires signing the bundled Astur XCUITest runner. Set ASTUR_IOS_DEVELOPMENT_TEAM to your Apple development team id, then run the test again.',
          {
            device,
            endpoint: lastFailure?.endpoint,
            hostPort: lastFailure?.hostPort,
            projectPath: config.projectPath,
            scheme: config.scheme,
            launchTimeout,
            attempts,
            xcodebuildOutput: lastFailure?.xcodebuildOutput,
            cause: lastFailure?.error
          }
        );
      }

      if (device.kind === 'real' && isIosKeychainOrSigningPrompt(lastFailure?.xcodebuildOutput)) {
        throw new AsturError(
          'IOS_SIGNING_KEYCHAIN_LOCKED',
          'Real iOS device execution needs access to the macOS signing keychain. Unlock your login keychain or allow codesign access for the Apple Development certificate, then run Astur again.',
          {
            device,
            endpoint: lastFailure?.endpoint,
            hostPort: lastFailure?.hostPort,
            projectPath: config.projectPath,
            scheme: config.scheme,
            launchTimeout,
            attempts,
            xcodebuildOutput: lastFailure?.xcodebuildOutput,
            cause: lastFailure?.error
          }
        );
      }

      if (device.kind === 'real' && isIosAppSignatureNotTrusted(lastFailure?.xcodebuildOutput)) {
        throw new AsturError(
          'IOS_APP_SIGNATURE_NOT_TRUSTED',
          `iOS refused to launch ${bundleId} because the app signature, entitlements, provisioning profile, or developer trust state is invalid on this device.`,
          {
            bundleId,
            device,
            endpoint: lastFailure?.endpoint,
            hostPort: lastFailure?.hostPort,
            projectPath: config.projectPath,
            scheme: config.scheme,
            launchTimeout,
            attempts,
            xcodebuildOutput: lastFailure?.xcodebuildOutput,
            cause: lastFailure?.error
          }
        );
      }

      const testLogs = join(derivedDataPath, 'Logs', 'Test');
      throw new AsturError(
        'IOS_XCTEST_AGENT_START_FAILED',
        `Failed to build or start the iOS XCUITest native agent. The xcodebuild test results are in ${testLogs}.`,
        {
          device,
          endpoint: lastFailure?.endpoint,
          hostPort: lastFailure?.hostPort,
          projectPath: config.projectPath,
          scheme: config.scheme,
          launchTimeout,
          attempts,
          testLogs,
          xcodebuildOutput: lastFailure?.xcodebuildOutput,
          cause: lastFailure?.error
        }
      );
    }

    return undefined;
  }
}

function findFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      server.close(() => {
        if (!address || typeof address === 'string') {
          reject(new AsturError('IOS_AGENT_PORT_UNAVAILABLE', 'Failed to allocate a host port for the iOS agent.'));
          return;
        }

        resolve(address.port);
      });
    });
  });
}

const defaultBundledIosAgentLaunchTimeoutMs = 30_000;

/** How long a failed agent start gives xcodebuild to stop on its own and write its results. */
const IOS_AGENT_START_FAILURE_GRACE_MS = 15_000;

function firstLine(value: string): string {
  return value.split(/\r?\n/).find(Boolean) ?? value.trim();
}

/** Internals exercised directly by the unit tests. Not part of the public API. */
export const __testing = {
  bundledAgentBuildSettings,
  terminateChildProcess
};
