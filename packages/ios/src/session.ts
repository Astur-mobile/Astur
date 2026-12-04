// One test's connection to an iOS device through the XCUITest agent.
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  unlink
} from 'node:fs/promises';
import { type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type {
  AppResetOptions,
  AppUnderTest,
  Bounds,
  Coordinates,
  DeviceInfo,
  DeviceOrientation,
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
  MobileElementSnapshot,
  NativeAgentCommandParams,
  NativeAgentCommandResponse,
  NativeAgentMethod,
  NormalizedCapabilities,
  RecordingStopOptions,
  SwipeGesture,
  UiEngine
} from '@astur-mobile/protocol';
import {
  AsturError,
  FLUTTER_NETWORK_CAPABILITIES,
  formatSelector,
  isPrintableCharacter,
  resolveRedactionOptions,
  toNetworkRecords,
  DEFAULT_METRO_URL,
  REACT_NATIVE_NETWORK_CAPABILITIES,
  ReactNativeNetworkObserver,
  browserUnsupported,
  defaultBrowserId,
  type BrowserCapabilities,
  type BrowserEngine,
  type NativeAgentClient,
  type NetworkCapabilities,
  type NetworkRedactionOptions,
  type NetworkRequestRecord,
  type PlatformSession,
  TimeoutError,
  type WebEvaluator,
  type WebViewSelector
} from '@astur-mobile/core';
import { IosAgentBridge } from './agentBridge.js';
import { appBundlesMatch } from './appBundle.js';
import { run, runText, spawnCommand } from './command.js';
import { attachFlutterNetwork, IOS_NO_NETWORK_CAPABILITIES, type FlutterNetworkAttachment } from './flutterNetwork.js';
import { createIwdpEvaluator } from './iwdpWebEvaluator.js';
import {
  IosNativeAgentRuntime,
  formatExitStatus,
  terminateChildProcess,
  waitForProcessExit
} from './agentProcess.js';
import { isIosAppInstallSignatureInvalid, commandErrorOutput } from './agentBuild.js';
import {
  parseSimctlAppList,
  DevicectlLockStateJson,
  runDevicectlJson,
  DevicectlAppInfo,
  DevicectlAppsJson,
  DevicectlProcessesJson
} from './devices.js';
import {
  allowsLegacyFallback,
  isAgentCommandUnsupported,
  isAgentCommandFailure,
  isAgentCommandTimeout
} from './agentFailures.js';

export class IosSession implements PlatformSession {
  readonly deviceInfo: DeviceInfo;
  readonly capabilities: NormalizedCapabilities;
  private readonly xcrunPath: string;
  private nativeAgent?: NativeAgentClient;
  private nativeAgentBridge?: IosAgentBridge;
  private nativeAgentProcess?: ChildProcess;
  private readonly unsupportedAgentMethods = new Set<NativeAgentMethod>();
  private recording?: {
    child: ChildProcess;
    path: string;
  };
  /** Set once a debug Flutter build's Dart VM service has been found. */
  private flutterNetwork?: FlutterNetworkAttachment;
  private flutterNetworkProbed = false;
  /**
   * Whether this session ever found a VM service. Relaunching publishes a new
   * one, so a Flutter session must re-probe; a session that never had one is
   * not Flutter (or is a release build) and must not pay the log query again.
   */
  private flutterNetworkEverFound = false;
  /** When the app was last launched, used to bound the VM service log search. */
  private flutterLaunchedAt?: number;
  /**
   * React Native's CDP Network subscription. `undefined` means "not probed
   * yet"; `null` means "probed, no debuggable target" — the normal answer for a
   * release build, cached so it is not re-probed on every call.
   */
  private reactNativeNetwork?: ReactNativeNetworkObserver | null;

  constructor(
    xcrunPath: string,
    deviceInfo: DeviceInfo,
    capabilities: NormalizedCapabilities,
    nativeAgent?: IosNativeAgentRuntime,
    renderer?: UiEngine
  ) {
    this.xcrunPath = xcrunPath;
    // XCUITest reads the merged accessibility tree for every app, Flutter
    // included, so iOS sessions are always 'native' from a test's perspective.
    // `renderer` carries what actually paints the pixels, which screenshot
    // baselines need and locators do not.
    this.deviceInfo = {
      ...deviceInfo,
      uiEngine: 'native',
      ...(renderer ? { renderer } : {})
    };
    this.capabilities = capabilities;
    this.nativeAgent = nativeAgent?.client;
    this.nativeAgentBridge = nativeAgent?.bridge;
    this.nativeAgentProcess = nativeAgent?.process;

    // When the XCUITest runner stops (a crash, or xcodebuild ending), nothing
    // will answer again. Tell the bridge, so commands fail at once instead of
    // each waiting out its timeout.
    const bridge = this.nativeAgentBridge;
    this.nativeAgentProcess?.once('exit', (code, signal) => {
      bridge?.agentExited(`xcodebuild ended with ${formatExitStatus(code, signal)}`);
    });
  }

  async close(): Promise<void> {
    if (this.flutterNetwork) {
      await this.flutterNetwork.vm.dispose().catch(() => undefined);
      this.flutterNetwork = undefined;
    }

    this.reactNativeNetwork?.dispose();
    this.reactNativeNetwork = undefined;

    if (this.recording) {
      await this.stopRecording().catch(() => undefined);
    }

    if (this.nativeAgentProcess) {
      // Group-signal (SIGINT, then SIGKILL) so the xcodebuild session and the
      // XCUITest runner it spawned are both torn down — a bare kill on the
      // xcodebuild pid leaves the runner holding the simulator.
      await terminateChildProcess(this.nativeAgentProcess);
      this.nativeAgentProcess = undefined;
    }

    if (this.nativeAgentBridge) {
      await this.nativeAgentBridge.close().catch(() => undefined);
      this.nativeAgentBridge = undefined;
    }

    return;
  }

  async installApp(path: string): Promise<void> {
    const materialized = await materializeIosInstallPath(path);
    try {
      if (this.isRealDevice()) {
        await this.devicectl(['device', 'install', 'app', '--device', this.deviceInfo.id, materialized.path]);
      } else {
        await this.simctl(['install', this.deviceInfo.id, materialized.path]);
      }
    } catch (error) {
      if (this.isRealDevice() && isIosAppInstallSignatureInvalid(error)) {
        throw new AsturError(
          'IOS_APP_INSTALL_SIGNATURE_INVALID',
          `iOS refused to install ${path} because the app signature, embedded provisioning profile, or developer trust state is invalid on this device.`,
          {
            appPath: path,
            installPath: materialized.path,
            device: this.deviceInfo,
            commandOutput: commandErrorOutput(error),
            cause: error
          }
        );
      }

      throw error;
    } finally {
      await materialized.cleanup?.().catch(() => undefined);
    }
  }

  async isInstalledAppCurrent(identifier: string, path: string): Promise<boolean | undefined> {
    // A real device keeps installed apps out of reach, and an .ipa is an
    // archive, not the bundle that gets installed: neither can be compared,
    // and "cannot tell" makes the runtime reinstall.
    if (this.isRealDevice() || !/\.app\/?$/.test(path)) {
      return undefined;
    }

    let container: string;
    try {
      container = (await this.simctl(['get_app_container', this.deviceInfo.id, identifier, 'app'])).stdout
        .toString('utf8')
        .trim();
    } catch {
      return false;
    }

    return appBundlesMatch(path, container).catch(() => undefined);
  }

  async isAppInstalled(identifier: string): Promise<boolean> {
    if (this.isRealDevice()) {
      const app = await this.realDeviceAppInfo(identifier).catch(() => undefined);
      return Boolean(app);
    }

    try {
      await this.simctl(['get_app_container', this.deviceInfo.id, identifier, 'app']);
      return true;
    } catch {
      return false;
    }
  }

  async uninstallApp(identifier: string): Promise<void> {
    if (this.isRealDevice()) {
      await this.devicectl(['device', 'uninstall', 'app', '--device', this.deviceInfo.id, identifier]);
      return;
    }

    await this.simctl(['uninstall', this.deviceInfo.id, identifier]);
  }

  async launchApp(options: LaunchOptions = {}): Promise<void> {
    if (options.url) {
      await this.openWeb(options.url);
      return;
    }

    const app = options.app ?? this.capabilities.app;
    const bundleId = app?.bundleId ?? app?.packageName;

    if (!bundleId) {
      throw new AsturError('IOS_BUNDLE_ID_REQUIRED', 'iOS launch requires app.bundleId.');
    }

    // Before the launch, not after: the log window is measured from here, and a
    // relaunch replaces any VM service the session was already attached to.
    this.invalidateFlutterNetwork();

    if (this.canUseNativeAppLifecycle(bundleId, 'app.launch')) {
      const command = await this.tryNativeCommand('app.launch');
      if (command.ok) {
        return;
      }
    }

    if (this.isRealDevice()) {
      await this.devicectl([
        'device',
        'process',
        'launch',
        '--device',
        this.deviceInfo.id,
        '--terminate-existing',
        bundleId
      ]);
      return;
    }

    await this.simctl(['launch', this.deviceInfo.id, bundleId]);
  }

  async terminateApp(): Promise<void> {
    const bundleId = this.resolveBundleId();
    if (this.canUseNativeAppLifecycle(bundleId, 'app.terminate')) {
      const command = await this.tryNativeCommand('app.terminate');
      if (command.ok) {
        return;
      }
    }

    if (this.isRealDevice()) {
      await this.terminateRealApp(bundleId);
      return;
    }

    await this.simctl(['terminate', this.deviceInfo.id, bundleId]);
  }

  async clearAppData(_identifier: string): Promise<void> {
    throw new AsturError(
      'IOS_APP_DATA_CLEAR_NOT_SUPPORTED',
      'iOS does not expose direct per-app data clearing through public local tooling. Use device.app.reset({ reinstall: true }) with an app path.'
    );
  }

  async clearAppCache(_identifier: string): Promise<void> {
    throw new AsturError(
      'IOS_APP_CACHE_CLEAR_NOT_SUPPORTED',
      'iOS does not expose direct per-app cache clearing through public local tooling. Use device.app.reset({ reinstall: true }) when a clean app container is required.'
    );
  }

  async grantPermission(identifier: string, permission: string): Promise<void> {
    if (this.isRealDevice()) {
      throw new AsturError(
        'IOS_REAL_DEVICE_PERMISSION_CONTROL_NOT_SUPPORTED',
        'iOS real devices do not expose reliable per-app permission mutation through Astur yet. Use app-controlled permission prompts or device settings.'
      );
    }

    await this.simctl(['privacy', this.deviceInfo.id, 'grant', normalizeIosPermission(permission), identifier]);
  }

  async revokePermission(identifier: string, permission: string): Promise<void> {
    if (this.isRealDevice()) {
      throw new AsturError(
        'IOS_REAL_DEVICE_PERMISSION_CONTROL_NOT_SUPPORTED',
        'iOS real devices do not expose reliable per-app permission mutation through Astur yet. Use app-controlled permission prompts or device settings.'
      );
    }

    await this.simctl(['privacy', this.deviceInfo.id, 'revoke', normalizeIosPermission(permission), identifier]);
  }

  async resetApp(options: AppResetOptions = {}): Promise<void> {
    if (options.reinstall === false) {
      throw new AsturError(
        'IOS_RESET_REQUIRES_REINSTALL',
        'iOS reset requires uninstalling and reinstalling the app because simctl has no direct app-data clear command.'
      );
    }

    const app: AppUnderTest = options.app ?? {
      ...this.capabilities.app,
      path: options.path ?? this.capabilities.app?.path,
      bundleId: options.bundleId ?? this.capabilities.app?.bundleId,
      packageName: options.packageName ?? this.capabilities.app?.packageName
    };
    const bundleId = options.bundleId ?? options.packageName ?? app.bundleId ?? app.packageName;
    const path = options.path ?? app.path;

    if (!bundleId) {
      throw new AsturError('IOS_BUNDLE_ID_REQUIRED', 'iOS reset requires app.bundleId.');
    }

    if (!path) {
      throw new AsturError('APP_PATH_REQUIRED', 'iOS reset requires an app path so Astur can reinstall after uninstall.');
    }

    await this.terminateApp().catch(() => undefined);
    await this.uninstallApp(bundleId).catch(() => undefined);
    await this.installApp(path);

    if (options.launch) {
      await this.launchApp({ app });
    }
  }

  async setOrientation(orientation: DeviceOrientation): Promise<void> {
    const command = await this.tryNativeCommand('device.setOrientation', { orientation });
    if (command.ok) {
      return;
    }

    throw xctestRequired('setting iOS orientation');
  }

  async getOrientation(): Promise<DeviceOrientation> {
    // Derived from the viewport rather than asked of the runner: a rotated
    // screen reports rotated bounds, and that cannot disagree with what is on
    // screen. It does not distinguish the two landscape directions, which is
    // the honest limit of reading geometry alone.
    const viewport = await this.getViewport();
    return viewport.width > viewport.height ? 'landscape' : 'portrait';
  }

  async listApps(options: { system?: boolean } = {}): Promise<InstalledApp[]> {
    if (this.isRealDevice()) {
      throw new AsturError(
        'IOS_REAL_DEVICE_APP_LIST_NOT_SUPPORTED',
        'Listing installed apps on a real iOS device is not exposed by devicectl. Use a simulator, or assert on the app under test directly.'
      );
    }

    const output = await runText(this.xcrunPath, ['simctl', 'listapps', this.deviceInfo.id]);
    return parseSimctlAppList(output, options.system === true);
  }

  async getForegroundApp(): Promise<ForegroundApp | undefined> {
    throw new AsturError(
      'IOS_FOREGROUND_APP_NOT_SUPPORTED',
      'iOS does not expose the foreground app to the host. Neither simctl nor devicectl reports it, and the XCTest runner is scoped to the app it launched. Assert on a screen element instead of on which app is frontmost.'
    );
  }

  async lockDevice(): Promise<void> {
    if (this.isRealDevice()) {
      throw new AsturError(
        'IOS_REAL_DEVICE_LOCK_NOT_SUPPORTED',
        'iOS real devices do not expose lock control through devicectl. Lock the device manually when testing lock behavior.'
      );
    }

    await this.simctl(['io', this.deviceInfo.id, 'screenConfig', 'power', 'off']);
  }

  async unlockDevice(): Promise<void> {
    if (this.isRealDevice()) {
      throw new AsturError(
        'IOS_REAL_DEVICE_UNLOCK_NOT_SUPPORTED',
        'iOS real devices do not expose unlock control through devicectl. Unlock the device manually before starting the run.'
      );
    }

    await this.simctl(['io', this.deviceInfo.id, 'screenConfig', 'power', 'on']);
  }

  async isDeviceLocked(): Promise<boolean> {
    if (this.isRealDevice()) {
      const result = await this.devicectlJson<DevicectlLockStateJson>([
        'device',
        'info',
        'lockState',
        '--device',
        this.deviceInfo.id
      ]);
      return result.result?.locked ?? result.result?.lockState?.toLowerCase() === 'locked';
    }

    throw new AsturError(
      'IOS_LOCK_STATE_NOT_SUPPORTED',
      'iOS Simulator does not expose a stable lock-state query through simctl.'
    );
  }

  async getTree(): Promise<MobileElementSnapshot> {
    const command = await this.tryNativeCommand('tree.get');
    if (command.ok) {
      return command.result;
    }

    throw xctestRequired('reading the iOS UI tree');
  }

  async getViewport(): Promise<Bounds> {
    const command = await this.tryNativeCommand('device.viewport');
    if (command.ok) {
      return command.result;
    }

    throw xctestRequired('reading the iOS viewport');
  }

  async findElement(selector: ElementSelector): Promise<MobileElementSnapshot | undefined> {
    const command = await this.tryNativeCommand('element.find', { selector });
    if (command.ok) {
      return command.result;
    }

    throw xctestRequired('finding iOS native UI elements');
  }

  async findElements(selector: ElementSelector): Promise<MobileElementSnapshot[]> {
    const command = await this.tryNativeCommand('element.findAll', { selector });
    if (command.ok) {
      return command.result;
    }

    throw xctestRequired('finding iOS native UI elements');
  }

  async findManyElements(selectors: ElementSelector[]): Promise<MobileElementSnapshot[]> {
    const command = await this.tryNativeCommand('element.findMany', { selectors });
    if (command.ok) {
      return command.result;
    }

    throw xctestRequired('finding iOS native UI elements');
  }

  private withDefaultElementWait<TOptions extends ElementWaitOptions>(options: TOptions): TOptions {
    if (options.timeout !== undefined) {
      return options;
    }

    return {
      ...options,
      timeout: this.capabilities.timeout
    };
  }

  async waitForElement(
    selector: ElementSelector,
    options: ElementWaitOptions = {}
  ): Promise<MobileElementSnapshot> {
    const waitOptions = this.withDefaultElementWait(options);
    const command = await this.tryNativeCommand('element.wait', {
      selector,
      options: waitOptions
    });
    if (command.ok && command.result) {
      return command.result;
    }

    // The agent answered: it waited the full timeout and found nothing. That
    // is a timeout, not a missing agent.
    if (command.ok) {
      const state = waitOptions.state ?? 'attached';
      throw new TimeoutError(`Timed out waiting for ${formatSelector(selector)} to be ${state}`, {
        selector,
        state,
        timeout: waitOptions.timeout
      });
    }

    throw xctestRequired('waiting for iOS native UI elements');
  }

  async waitForElementHidden(selector: ElementSelector, options: ElementWaitOptions = {}): Promise<void> {
    const command = await this.tryNativeCommand('element.wait', {
      selector,
      options: this.withDefaultElementWait({
        ...options,
        state: 'hidden'
      })
    });
    if (command.ok) {
      return;
    }

    throw xctestRequired('waiting for iOS native UI elements to be hidden');
  }

  async tapElement(selector: ElementSelector, options: ElementTapOptions = {}): Promise<void> {
    const command = await this.tryNativeCommand('element.tap', {
      selector,
      options: this.withDefaultElementWait(options)
    });
    if (command.ok) {
      return;
    }

    throw xctestRequired('tapping iOS native UI elements');
  }

  async doubleTapElement(selector: ElementSelector, options: ElementDoubleTapOptions = {}): Promise<void> {
    const command = await this.tryNativeCommand('element.doubleTap', {
      selector,
      options: this.withDefaultElementWait(options)
    });
    if (command.ok) {
      return;
    }

    throw xctestRequired('double-tapping iOS native UI elements');
  }

  async longPressElement(selector: ElementSelector, options: ElementLongPressOptions = {}): Promise<void> {
    const command = await this.tryNativeCommand('element.longPress', {
      selector,
      options: this.withDefaultElementWait(options)
    });
    if (command.ok) {
      return;
    }

    throw xctestRequired('long-pressing iOS native UI elements');
  }

  async fillElement(selector: ElementSelector, value: string, options: ElementFillOptions = {}): Promise<void> {
    const command = await this.tryNativeCommand('element.fill', {
      selector,
      value,
      options: this.withDefaultElementWait(options)
    });
    if (command.ok) {
      return;
    }

    throw xctestRequired('filling iOS native UI elements');
  }

  async dragElement(
    selector: ElementSelector,
    target: ElementDragTarget,
    options: ElementDragOptions = {}
  ): Promise<void> {
    const command = await this.tryNativeCommand('element.drag', {
      selector,
      target,
      options: this.withDefaultElementWait(options)
    });
    if (command.ok) {
      return;
    }

    throw xctestRequired('dragging iOS native UI elements');
  }

  async tap(target: Coordinates): Promise<void> {
    const command = await this.tryNativeCommand('gesture.tap', { target });
    if (command.ok) {
      return;
    }

    throw xctestRequired('tapping iOS native UI');
  }

  async doubleTap(target: Coordinates, options: DoubleTapOptions = {}): Promise<void> {
    const command = await this.tryNativeCommand('gesture.doubleTap', { target, options });
    if (command.ok) {
      return;
    }

    throw xctestRequired('double-tapping iOS native UI');
  }

  async longPress(target: Coordinates, options: LongPressOptions = {}): Promise<void> {
    const command = await this.tryNativeCommand('gesture.longPress', { target, options });
    if (command.ok) {
      return;
    }

    throw xctestRequired('long-pressing iOS native UI');
  }

  async fill(selector: ElementSelector, value: string): Promise<void> {
    await this.fillElement(selector, value);
  }

  async pressKey(key: string): Promise<void> {
    if (['back', 'escape'].includes(key.trim().toLowerCase())) {
      await this.dismissKeyboard();
      return;
    }

    // A single printable character is just typing it, on both platforms — see
    // `isPrintableCharacter`. Android routes the same call to `input text`.
    if (isPrintableCharacter(key)) {
      await this.typeText(key);
      return;
    }

    throw xctestRequired('pressing iOS keys');
  }

  async typeText(text: string): Promise<void> {
    const command = await this.tryNativeCommand('keyboard.type', { text });
    if (command.ok) {
      return;
    }

    throw xctestRequired('typing into the focused iOS input');
  }

  /**
   * Attaches to a debug Flutter build's Dart VM service, once per session.
   *
   * Probed lazily rather than at launch: most iOS sessions are not Flutter, and
   * the log query costs a few seconds that a session which never asks about
   * network traffic should not pay.
   */
  private async resolveFlutterNetwork(): Promise<FlutterNetworkAttachment | undefined> {
    if (this.flutterNetworkProbed) {
      return this.flutterNetwork;
    }

    this.flutterNetworkProbed = true;

    // Real devices keep the VM service on the device, reachable only through a
    // usbmuxd tunnel that Astur does not open yet, so the simulator's loopback
    // shortcut does not apply. Reported as unsupported rather than attempted.
    if (this.isRealDevice()) {
      return undefined;
    }


    this.flutterNetwork = await attachFlutterNetwork({
      udid: this.deviceInfo.id,
      requestTimeoutMs: this.capabilities.timeout,
      runLogShow: async (udid, window) => {
        return runText(this.xcrunPath, [
          'simctl',
          'spawn',
          udid,
          'log',
          'show',
          '--style',
          'compact',
          '--last',
          window,
          '--predicate',
          'eventMessage CONTAINS "Dart VM service"'
        ]);
      }
    }).catch(() => undefined);

    if (this.flutterNetwork) {
      this.flutterNetworkEverFound = true;
    }

    return this.flutterNetwork;
  }

  /**
   * Drops the cached VM service after a relaunch, which publishes a new one on
   * a new port. Without this the session keeps talking to a dead service and
   * reports an empty profile rather than the traffic the test just made.
   */
  private invalidateFlutterNetwork(): void {
    this.flutterLaunchedAt = Date.now();
    if (!this.flutterNetworkEverFound) {
      return;
    }

    const previous = this.flutterNetwork;
    this.flutterNetwork = undefined;
    this.flutterNetworkProbed = false;
    void previous?.vm.dispose().catch(() => undefined);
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
   * The reporter lives in `ReactCommon`, so this is the same transport and the
   * same client as Android — only the discovery path above it differs.
   */
  private async resolveReactNativeNetwork(): Promise<ReactNativeNetworkObserver | undefined> {
    if (this.reactNativeNetwork !== undefined) {
      // Wait for the subscription to come back after a relaunch, for the same
      // reason as Android: the inspector page registers only once the bundle
      // has loaded, and earlier traffic would be missed rather than delayed.
      await this.reactNativeNetwork?.ensureLive();
      return this.reactNativeNetwork ?? undefined;
    }

    const observer = new ReactNativeNetworkObserver(
      this.metroUrl,
      this.capabilities.app?.bundleId ?? this.capabilities.app?.packageName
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
    const attachment = await this.resolveFlutterNetwork();
    if (!attachment) {
      // Flutter first because its probe is already cached by this point; React
      // Native is the fallback, detected by connecting rather than assumed.
      return (await this.resolveReactNativeNetwork())
        ? REACT_NATIVE_NETWORK_CAPABILITIES
        : IOS_NO_NETWORK_CAPABILITIES;
    }

    return FLUTTER_NETWORK_CAPABILITIES;
  }

  async getNetworkRequests(options?: NetworkRedactionOptions): Promise<NetworkRequestRecord[]> {
    const attachment = await this.resolveFlutterNetwork();
    if (!attachment) {
      const reactNative = await this.resolveReactNativeNetwork();
      if (reactNative) {
        return reactNative.records(options);
      }

      throw new AsturError(
        'NETWORK_OBSERVATION_UNSUPPORTED',
        IOS_NO_NETWORK_CAPABILITIES.coverage
      );
    }

    const profile = await attachment.vm.getHttpProfile();
    return toNetworkRecords(profile, resolveRedactionOptions(options));
  }

  async clearNetworkRequests(): Promise<void> {
    // Deliberately does not start discovery. The test fixture clears before
    // every test, and probing there would charge every single test the log
    // query — including the great majority that never look at network traffic.
    // Nothing has been recorded while unattached anyway, so there is nothing to
    // clear; the first read attaches and enables recording.
    const attachment = this.flutterNetwork;
    if (!attachment) {
      // Same rule for React Native: clear an observer that already exists, but
      // never start discovery from here. Awaited so the subscription is live
      // again before the test causes traffic.
      await this.reactNativeNetwork?.clear();
      return;
    }

    // Re-enable on every clear: the setting is scoped to the isolate, so a
    // restart between tests silently stops recording otherwise.
    await attachment.vm.enableHttpProfiling().catch(() => undefined);
    await attachment.vm.clearHttpProfile();
  }

  async getKeyboardState(): Promise<KeyboardState> {
    const command = await this.tryNativeCommand('keyboard.state');
    if (command.ok) {
      return command.result;
    }

    return { visible: false };
  }

  async dismissKeyboard(): Promise<void> {
    const command = await this.tryNativeCommand('keyboard.dismiss');
    if (command.ok) {
      return;
    }

    throw xctestRequired('dismissing the iOS keyboard');
  }

  async swipe(gesture: SwipeGesture): Promise<void> {
    const command = await this.tryNativeCommand('gesture.swipe', { gesture });
    if (command.ok) {
      return;
    }

    throw xctestRequired('swiping iOS native UI');
  }

  async drag(gesture: DragGesture): Promise<void> {
    const command = await this.tryNativeCommand('gesture.drag', { gesture });
    if (command.ok) {
      return;
    }

    throw xctestRequired('dragging iOS native UI');
  }

  async screenshot(): Promise<Buffer> {
    if (this.isRealDevice()) {
      const command = await this.tryNativeCommand('device.screenshot');
      if (command.ok) {
        return Buffer.from(command.result.base64, 'base64');
      }

      throw xctestRequired('capturing a real iOS device screenshot');
    }

    // Prefer native agent screenshot for simulators when available: simctl io screenshot
    // can hang indefinitely when xcodebuild test is concurrently managing the simulator process.
    if (this.nativeAgent?.info.capabilities.includes('device.screenshot')) {
      const command = await this.tryNativeCommand('device.screenshot');
      if (command.ok) {
        return Buffer.from(command.result.base64, 'base64');
      }
    }

    const path = join(tmpdir(), `astur-${process.pid}-${Date.now()}.png`);
    await this.simctl(['io', this.deviceInfo.id, 'screenshot', path]);

    try {
      return await readFile(path);
    } finally {
      await unlink(path).catch(() => undefined);
    }
  }

  async startRecording(): Promise<void> {
    if (this.isRealDevice()) {
      throw new AsturError(
        'IOS_REAL_DEVICE_RECORDING_NOT_SUPPORTED',
        'iOS real-device screen recording is not supported yet. Use screenshots or simulator video for now.'
      );
    }

    if (this.recording) {
      throw new AsturError('RECORDING_ALREADY_STARTED', 'iOS simulator recording is already running for this session.');
    }

    const path = join(tmpdir(), `astur-${process.pid}-${Date.now()}.mp4`);
    const child = spawnCommand(this.xcrunPath, ['simctl', 'io', this.deviceInfo.id, 'recordVideo', path]);
    this.recording = { child, path };
  }

  async stopRecording(options: RecordingStopOptions = {}): Promise<Buffer | undefined> {
    const recording = this.recording;
    if (!recording) {
      return undefined;
    }

    this.recording = undefined;
    recording.child.kill('SIGINT');
    await waitForProcessExit(recording.child, 5_000);

    if (options.discard) {
      await unlink(recording.path).catch(() => undefined);
      return undefined;
    }

    try {
      return await readFile(recording.path);
    } finally {
      await unlink(recording.path).catch(() => undefined);
    }
  }

  private browserEngine(): BrowserEngine {
    return this.capabilities.browser?.engine ?? 'safari';
  }

  private browserBundleId(): string {
    return this.capabilities.browser?.id ?? defaultBrowserId(this.browserEngine());
  }

  async getBrowserCapabilities(): Promise<BrowserCapabilities> {
    const engine = this.browserEngine();
    if (engine !== 'safari') {
      return browserUnsupported('ios', `${engine} cannot be driven on iOS; use engine 'safari'`);
    }

    const identifier = this.browserBundleId();
    const real = this.isRealDevice();

    return {
      supported: true,
      engine,
      identifier,
      coverage: 'WKWebView DOM in Safari over the WebKit remote inspector (ios-webkit-debug-proxy); '
        + "Safari's own UI (address bar, tabs) is native and not part of the page"
        + (real ? '. A real device also needs Settings > Safari > Advanced > Web Inspector enabled' : '')
    };
  }

  async openBrowser(url: string): Promise<void> {
    // Safari *is* the URL handler on iOS, so this is the same call `openWeb`
    // makes — the distinction exists so a driver that cannot target a browser
    // can omit it while still opening deep links.
    await this.openWeb(url);
  }

  async openWeb(url: string): Promise<void> {
    if (this.isRealDevice()) {
      await this.devicectl([
        'device',
        'process',
        'launch',
        '--device',
        this.deviceInfo.id,
        '--payload-url',
        url,
        'com.apple.mobilesafari'
      ]);
      return;
    }

    await this.simctl(['openurl', this.deviceInfo.id, url]);
  }

  /**
   * Opens a WKWebView DOM transport via ios-webkit-debug-proxy (WebKit RWI →
   * CDP-like). Backs {@link AsturDevice.webContext} on iOS so the same engine-
   * agnostic bridge that drives Android WebViews drives WKWebViews too. Requires
   * the app's WKWebView to set `isInspectable = true` (iOS 16.4+).
   */
  async createWebEvaluator(selector: WebViewSelector = {}): Promise<WebEvaluator> {
    return createIwdpEvaluator({
      udid: this.deviceInfo.id,
      deviceKind: this.deviceInfo.kind,
      bundleId: selector.packageName ?? this.capabilities.app?.bundleId ?? this.capabilities.app?.packageName,
      selector,
      timeoutMs: selector.timeout
    });
  }

  private canUseNativeAppLifecycle(bundleId: string, method: 'app.launch' | 'app.terminate'): boolean {
    const configuredBundleId = this.capabilities.app?.bundleId ?? this.capabilities.app?.packageName;
    return Boolean(
      this.nativeAgent
      && configuredBundleId === bundleId
      && this.nativeAgent.info.capabilities.includes(method)
    );
  }

  private async tryNativeCommand<M extends NativeAgentMethod>(
    method: M,
    params?: NativeAgentCommandParams<M>
  ): Promise<{ ok: true; result: NativeAgentCommandResponse<M> } | { ok: false }> {
    if (!this.nativeAgent) {
      if (this.capabilities.agent.mode === 'off') {
        return { ok: false };
      }

      if (this.capabilities.agent.mode === 'required' || !allowsLegacyFallback(this.capabilities, 'failure')) {
        throw new AsturError(
          'IOS_XCTEST_AGENT_UNAVAILABLE',
          `iOS native agent is unavailable while running ${method}.`,
          {
            method
          },
          { retryable: false }
        );
      }

      return { ok: false };
    }

    if (this.unsupportedAgentMethods.has(method)) {
      if (this.capabilities.agent.mode === 'required' || !allowsLegacyFallback(this.capabilities, 'unsupported')) {
        throw new AsturError(
          'IOS_XCTEST_AGENT_COMMAND_UNSUPPORTED',
          `iOS XCTest agent does not advertise support for ${method}.`,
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
          'IOS_XCTEST_AGENT_COMMAND_UNSUPPORTED',
          `iOS XCTest agent does not advertise support for ${method}.`,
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
      // The runner is gone. Say so as it is: wrapping it as a failed command,
      // or falling back, would hide why every later step fails too.
      if (error instanceof AsturError && IOS_AGENT_GONE_CODES.has(error.code)) {
        throw error;
      }

      if (isAgentCommandUnsupported(error)) {
        this.unsupportedAgentMethods.add(method);
        if (allowsLegacyFallback(this.capabilities, 'unsupported')) {
          return { ok: false };
        }

        throw new AsturError(
          'IOS_XCTEST_AGENT_COMMAND_UNSUPPORTED',
          `iOS XCTest agent does not support ${method}.`,
          {
            endpoint: this.nativeAgent.endpoint,
            method,
            cause: error
          },
          { retryable: false }
        );
      }

      if (isAgentCommandFailure(error)) {
        if (allowsLegacyFallback(this.capabilities, 'failure')) {
          return { ok: false };
        }

        throw new AsturError(
          'IOS_XCTEST_AGENT_COMMAND_FAILED',
          `iOS native agent command ${method} failed.`,
          {
            endpoint: this.nativeAgent.endpoint,
            method,
            cause: error
          }
        );
      }

      if (isAgentCommandTimeout(error)) {
        if (allowsLegacyFallback(this.capabilities, 'failure')) {
          return { ok: false };
        }

        throw new AsturError(
          'IOS_XCTEST_AGENT_COMMAND_TIMEOUT',
          `iOS native agent command ${method} timed out.`,
          {
            endpoint: this.nativeAgent.endpoint,
            method,
            cause: error
          }
        );
      }

      this.nativeAgent = undefined;
      if (!allowsLegacyFallback(this.capabilities, 'failure')) {
        throw new AsturError(
          'IOS_XCTEST_AGENT_COMMAND_FAILED',
          `iOS native agent command ${method} failed.`,
          {
            method,
            cause: error
          }
        );
      }

      return { ok: false };
    }
  }

  private simctl(args: readonly string[]) {
    return run(this.xcrunPath, ['simctl', ...args]);
  }

  private devicectl(args: readonly string[]) {
    return run(this.xcrunPath, ['devicectl', ...args]);
  }

  private devicectlJson<T>(args: readonly string[]): Promise<T> {
    return runDevicectlJson<T>(this.xcrunPath, args);
  }

  private isRealDevice(): boolean {
    return this.deviceInfo.kind === 'real';
  }

  private async realDeviceAppInfo(bundleId: string): Promise<DevicectlAppInfo | undefined> {
    const result = await this.devicectlJson<DevicectlAppsJson>([
      'device',
      'info',
      'apps',
      '--device',
      this.deviceInfo.id,
      '--bundle-id',
      bundleId
    ]);

    return result.result?.apps?.find((app) => app.bundleIdentifier === bundleId);
  }

  private async terminateRealApp(bundleId: string): Promise<void> {
    const app = await this.realDeviceAppInfo(bundleId).catch(() => undefined);
    const appUrl = app?.url;
    const processes = await this.devicectlJson<DevicectlProcessesJson>([
      'device',
      'info',
      'processes',
      '--device',
      this.deviceInfo.id
    ]).catch(() => undefined);
    const process = processes?.result?.runningProcesses?.find((candidate) => {
      if (typeof candidate.processIdentifier !== 'number') {
        return false;
      }

      return appUrl
        ? candidate.executable?.startsWith(appUrl)
        : candidate.executable?.includes(`/${bundleId}`) === true;
    });

    if (process?.processIdentifier === undefined) {
      return;
    }

    await this.devicectl([
      'device',
      'process',
      'terminate',
      '--device',
      this.deviceInfo.id,
      '--pid',
      String(process.processIdentifier)
    ]);
  }

  private resolveBundleId(app: AppUnderTest | undefined = this.capabilities.app): string {
    const bundleId = app?.bundleId ?? app?.packageName;
    if (!bundleId) {
      throw new AsturError('IOS_BUNDLE_ID_REQUIRED', 'iOS app management requires app.bundleId.');
    }

    return bundleId;
  }
}

export async function ensureIosAppInstalled(session: IosSession, capabilities: NormalizedCapabilities): Promise<void> {
  const app = capabilities.app;
  if (!app) {
    return;
  }

  const identifier = app.bundleId ?? app.packageName;
  const forceInstall = process.env.ASTUR_IOS_APP_FORCE_INSTALL === '1';
  if (identifier === 'dev.astur.iosagent.host' && !app.path) {
    return;
  }
  if (forceInstall && app.path) {
    await session.installApp(app.path);
    return;
  }

  if (identifier) {
    const installed = await session.isAppInstalled(identifier).catch(() => false);
    if (installed) {
      return;
    }

    if (!app.path) {
      throw new AsturError(
        'IOS_APP_NOT_INSTALLED',
        `iOS app ${identifier} is not installed on ${session.deviceInfo.name}. Pass --app <Simulator.app> or install the app before starting codegen.`,
        {
          identifier,
          device: session.deviceInfo
        }
      );
    }
  }

  if (!app.path) {
    return;
  }

  await session.installApp(app.path);
}

export async function resolveIosAppMetadata(capabilities: NormalizedCapabilities): Promise<NormalizedCapabilities> {
  const app = capabilities.app;
  if (!app?.path || app.bundleId || app.packageName) {
    return capabilities;
  }

  const bundleId = await inferIosBundleId(app.path);
  return {
    ...capabilities,
    app: {
      ...app,
      bundleId
    }
  };
}

async function inferIosBundleId(path: string): Promise<string> {
  const materialized = await materializeIosInstallPath(path);
  try {
    const plist = join(materialized.path, 'Info.plist');
    const result = await run('/usr/libexec/PlistBuddy', ['-c', 'Print:CFBundleIdentifier', plist]);
    const bundleId = result.stdout.toString('utf8').trim();
    if (!bundleId) {
      throw new AsturError('IOS_BUNDLE_ID_INFERENCE_FAILED', `No CFBundleIdentifier was found in ${plist}.`);
    }

    return bundleId;
  } finally {
    await materialized.cleanup?.().catch(() => undefined);
  }
}

/** The bridge's answers when the XCUITest runner has stopped taking commands, or the session closed it. */
const IOS_AGENT_GONE_CODES: ReadonlySet<string> = new Set([
  'IOS_XCTEST_AGENT_EXITED',
  'IOS_XCTEST_AGENT_UNRESPONSIVE',
  'AGENT_DISCONNECTED'
]);

function xctestRequired(action: string): AsturError {
  return new AsturError(
    'XCTEST_AGENT_REQUIRED',
    `Astur cannot complete ${action} without the iOS XCUITest agent. This is an iOS platform requirement, not an Appium requirement.`,
    undefined,
    { retryable: false }
  );
}

function normalizeIosPermission(permission: string): string {
  const value = permission.trim().toLowerCase().replace(/[\s-]+/g, '-');
  const aliases: Record<string, string> = {
    camera: 'camera',
    microphone: 'microphone',
    photos: 'photos',
    photo: 'photos',
    contacts: 'contacts',
    calendar: 'calendar',
    reminders: 'reminders',
    location: 'location',
    'location-always': 'location-always',
    'location-when-in-use': 'location',
    notifications: 'notifications'
  };

  return aliases[value] ?? value;
}

async function materializeIosInstallPath(path: string): Promise<{ path: string; cleanup?: () => Promise<void> }> {
  if (extname(path).toLowerCase() !== '.ipa') {
    return { path };
  }

  const dir = await mkdtemp(join(tmpdir(), 'astur-ios-ipa-'));

  try {
    await run('/usr/bin/ditto', ['-x', '-k', path, dir]);
    const appPath = await findFirstAppBundle(join(dir, 'Payload')) ?? await findFirstAppBundle(dir);
    if (!appPath) {
      throw new AsturError('IOS_IPA_APP_NOT_FOUND', `No .app bundle was found inside IPA: ${path}`);
    }

    return {
      path: appPath,
      cleanup: () => rm(dir, { recursive: true, force: true })
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function findFirstAppBundle(root: string): Promise<string | undefined> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return undefined;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const fullPath = join(root, entry.name);
    if (entry.name.endsWith('.app')) {
      return fullPath;
    }

    const nested = await findFirstAppBundle(fullPath);
    if (nested) {
      return nested;
    }
  }

  return undefined;
}
