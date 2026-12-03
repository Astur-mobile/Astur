// One test's connection to an Android device: the agent when it can do the job,
// adb when it can't, plus WebViews and Flutter.
import { type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import type {
  AppResetOptions,
  AppUnderTest,
  Bounds,
  Coordinates,
  DeviceFileEntry,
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
  type PlatformSession,
  type WebEvaluator
} from '@astur-mobile/core';
import { run, runText, spawnCommand } from './command.js';
import { parseUiAutomatorXml } from './uiautomatorXml.js';
import { FlutterProcess } from './flutter/process.js';
import { AndroidNativeAgentRuntime, runningAndroidAgents, installedApkMatches } from './agentRuntime.js';
import {
  androidRotationForOrientation,
  androidOrientationForRotation,
  parseAndroidPackageList,
  parseAndroidForegroundApp,
  parseAndroidLockState,
  escapeAndroidInputText,
  normalizeAndroidKey,
  quoteAndroidInputText,
  parseAndroidLs,
  parseAndroidWebViewSockets,
  parseAndroidKeyboardState
} from './adbOutput.js';
import {
  allowsLegacyFallback,
  agentCommandFailed,
  agentErrorCause,
  agentSentNoInput,
  FINAL_ELEMENT_ACTION_CODES,
  isAgentCommandUnsupported,
  isAgentRefusedBeforeRunning,
  isAgentCommandFailure,
  READ_ONLY_AGENT_METHODS
} from './agentFailures.js';
import {
  isBrowserSocket,
  devtoolsRequest,
  orderSocketsForTarget,
  readDevtoolsTargets,
  DevtoolsTarget,
  matchesWebViewSelector,
  webViewContextFromTarget
} from './webview.js';

export interface FlutterRuntime {
  process: FlutterProcess;
  vm?: FlutterVmService;
  started: boolean;
  /** Foreground component captured at first launch, used to re-foreground after a hot restart. */
  component?: { packageName: string; activity: string };
}

export class AndroidSession implements PlatformSession {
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

function isElementSelectorTarget(target: ElementDragTarget): target is { selector: ElementSelector } {
  return 'selector' in target;
}

function normalizeAndroidPermission(permission: string): string {
  const value = permission.trim();
  if (value.includes('.')) {
    return value;
  }

  return `android.permission.${value.replace(/[\s-]+/g, '_').toUpperCase()}`;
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
