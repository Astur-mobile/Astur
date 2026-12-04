#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { realpathSync } from 'node:fs';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAndroidDriver } from '@astur-mobile/android';
import { AsturError, AsturRuntime, AsturDevice } from '@astur-mobile/core';
import { createIosDriver } from '@astur-mobile/ios';
import type {
  AsturConfig,
  DeviceInfo,
  DeviceKind,
  DoctorCheck,
  ElementSelector,
  LocatorSuggestion,
  MobileElementSnapshot,
  PlatformName,
  SwipeGesture
} from '@astur-mobile/protocol';
import {
  __testing as inspectorServerTesting,
  startInspectorServer,
  type InspectorAppActionKind,
  type InspectorDeviceAction
} from './inspectorServer.js';
import { openExternal } from './openExternal.js';
import { buildInitFiles, defaultInitAnswers, initTargetChoices, promptInitAnswers } from './scaffold.js';

interface CodegenArgs {
  help: boolean;
  json: boolean;
  ui: boolean;
  launch: boolean;
  platform?: PlatformName;
  deviceKind?: DeviceKind;
  deviceId?: string;
  appPath?: string;
  appId?: string;
  launchTimeout?: number;
}

interface CodegenBootstrap {
  selected: DeviceInfo;
  launched: boolean;
  launchWarning?: string;
  tree: MobileElementSnapshot;
  treeNodeCount: number;
  visibleNodeCount: number;
  suggestions: LocatorSuggestion[];
  suggestion?: LocatorSuggestion;
  /** Live device — caller is responsible for closing it. */
  device: AsturDevice;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const [command = 'help', ...rest] = argv;

  switch (command) {
    case 'doctor':
      await doctor(rest);
      break;
    case 'devices':
      await devices(rest);
      break;
    case 'init':
      await init(rest);
      break;
    case 'test':
      await runPlaywright(rest);
      break;
    case 'codegen':
      await codegen(rest);
      break;
    case 'screenshot':
      await screenshot(rest);
      break;
    case 'inspect':
      await codegen(rest);
      break;
    case '-h':
    case '--help':
    case 'help':
      help();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      help();
      process.exitCode = 1;
  }
}

function createRuntime(): AsturRuntime {
  const runtime = new AsturRuntime().register(createAndroidDriver());

  if (supportsLocalIos()) {
    runtime.register(createIosDriver());
  }

  return runtime;
}

async function doctor(args: string[]): Promise<void> {
  const checks = await createRuntime().doctor();
  if (!supportsLocalIos()) {
    checks.push(createIosSkipCheck());
  }
  printChecks(checks, { verbose: args.includes('--verbose') });

  if (checks.some((check) => check.status === 'fail')) {
    process.exitCode = 1;
  }
}

async function devices(args: string[]): Promise<void> {
  const platform = args.includes('--android') ? 'android' : args.includes('--ios') ? 'ios' : undefined;
  if (platform === 'ios' && !supportsLocalIos()) {
    printHeader('devices', 'Connected devices and available simulators');
    console.log(`\n${colors.yellow('iOS devices are not available on this host.')}`);
    console.log(colors.dim('Local iOS automation requires macOS with Xcode.'));
    return;
  }

  const found = await createRuntime().listDevices(platform);
  printDevices(found);
}

async function init(args: string[]): Promise<void> {
  printHeader('init', 'Create Astur Playwright config and starter test');
  const useDefaults = args.includes('--yes') || args.includes('-y') || !process.stdin.isTTY;
  const answers = useDefaults ? defaultInitAnswers() : await promptInitAnswers();

  for (const file of buildInitFiles(answers)) {
    await writeIfMissing(file.path, file.contents);
  }

  console.log('\nCreated Astur starter files.');
  console.log(colors.dim('Next: run `npx astur-mobile doctor`, then `npx astur-mobile test`.'));
}

/**
 * Capture one frame from a connected device.
 *
 * Reuses codegen's argument parsing and device selection so `--android`,
 * `--device`, and the rest mean the same thing here as they do there; the only
 * addition is `-o` for the output path. Deliberately does not install or launch
 * anything — capturing a screen should never change what is on it.
 */
async function screenshot(args: string[]): Promise<void> {
  const outputIndex = args.findIndex((arg) => arg === '-o' || arg === '--output');
  const output = outputIndex >= 0 ? args[outputIndex + 1] : undefined;
  const passthrough = outputIndex >= 0 ? args.filter((_, i) => i !== outputIndex && i !== outputIndex + 1) : args;
  const parsed = parseCodegenArgs(passthrough);

  if (parsed.help) {
    printHeader('screenshot', 'Capture a device screen');
    console.log(`
${colors.bold('Usage')}
  astur screenshot [options]

${colors.bold('Options')}
  -o, --output <path>  Where to write the PNG. Default: screenshot.png
  --android | --ios    Restrict to one platform
  --device <id>        Capture from a specific device id/UDID
  --emulator | --simulator | --real
`);
    return;
  }

  if (outputIndex >= 0 && !output) {
    printHeader('screenshot', 'Capture a device screen');
    console.log(`\n${colors.yellow('--output needs a file path.')}`);
    process.exitCode = 1;
    return;
  }

  if (parsed.platform === 'ios' && !supportsLocalIos()) {
    printHeader('screenshot', 'Capture a device screen');
    console.log(`\n${colors.yellow('iOS capture requires macOS with Xcode.')}`);
    process.exitCode = 1;
    return;
  }

  const runtime = createRuntime();
  const available = await runtime.listDevices(parsed.platform);
  const selected = selectCodegenDevice(available, parsed.deviceId, parsed.deviceKind);

  if (!selected) {
    printHeader('screenshot', 'Capture a device screen');
    console.log(`\n${colors.yellow('No matching online/booted device was found.')}`);
    console.log(colors.dim('Run `astur devices` to list available targets.'));
    process.exitCode = 1;
    return;
  }

  printHeader('screenshot', 'Capture a device screen');

  const target = resolve(process.cwd(), output ?? 'screenshot.png');
  const config = buildCodegenConfig(selected, { ...parsed, launch: false });
  let device: AsturDevice;
  try {
    device = await createCodegenDevice(runtime, config, { forceIosAppInstall: false });
  } catch (err) {
    console.error(`\n${colors.red('Failed to connect to device:')} ${formatCodegenConnectionError(err)}`);
    process.exitCode = 1;
    return;
  }

  try {
    await writeFile(target, await device.screenshot());
    console.log(`\n${colors.green('Saved')} ${target}`);
    console.log(colors.dim(`${selected.name} (${selected.platform}, ${selected.id})`));
  } finally {
    await device.close().catch(() => undefined);
  }
}

async function codegen(args: string[]): Promise<void> {
  const parsed = parseCodegenArgs(args);

  if (parsed.help) {
    printCodegenHelp();
    return;
  }

  if (parsed.platform === 'ios' && !supportsLocalIos()) {
    printHeader('codegen', 'Playwright-style mobile inspector bootstrap');
    console.log(`\n${colors.yellow('iOS codegen requires macOS with Xcode.')}`);
    process.exitCode = 1;
    return;
  }

  const runtime = createRuntime();
  const available = await runtime.listDevices(parsed.platform);
  const selected = selectCodegenDevice(available, parsed.deviceId, parsed.deviceKind);

  if (!selected) {
    printHeader('codegen', 'Playwright-style mobile inspector bootstrap');
    console.log(`\n${colors.yellow('No matching online/booted device was found.')}`);
    console.log(colors.dim('Run `astur devices` to list available targets.'));
    process.exitCode = 1;
    return;
  }

  // ── Live inspector path (default) ─────────────────────────────────────────
  if (parsed.ui) {
    printHeader('codegen', 'Astur Inspector UI');

    // Create device without fetching tree — server streams everything
    const config = buildCodegenConfig(selected, parsed);
    printCodegenPreparation(selected, config);
    let device: AsturDevice;
    let selectedDevice = selected;
    // The --app / --app-id launch args were provided for the platform the
    // session started on. They cannot carry across an Android<->iOS switch:
    // artifact extensions differ (.apk vs .app/.ipa) and app-id namespaces
    // differ. Remember the original platform so switchDevice only re-applies
    // them on a same-platform switch.
    const appArgsPlatform = selected.platform;
    // Build the config for a device we switch or revive to, re-applying the
    // launch args correctly: keep --app-id only on the same platform (bundle
    // id / package is platform-specific but the same across simulator and real
    // device), and keep --app only when its artifact (.apk/.app/.ipa) matches
    // the target — otherwise an incompatible install would fail the switch.
    const buildSwitchConfig = (target: DeviceInfo): AsturConfig => {
      const sameAppPlatform = target.platform === appArgsPlatform;
      return buildCodegenConfig(target, {
        ...parsed,
        platform: target.platform,
        deviceId: target.id,
        appPath: sameAppPlatform && appPathMatchesDevice(parsed.appPath, target) ? parsed.appPath : undefined,
        appId: sameAppPlatform ? parsed.appId : undefined,
        launch: false
      });
    };
    try {
      device = await createCodegenDevice(runtime, config, {
        forceIosAppInstall: selectedDevice.platform === 'ios' && Boolean(parsed.appPath)
      });
      if (parsed.launch && config.app) {
        await device.app.launch();
      }
    } catch (err) {
      console.error(`\n${colors.red('Failed to connect to device:')} ${formatCodegenConnectionError(err)}`);
      process.exitCode = 1;
      return;
    }

    let handle: { port: number; close(): void };
    try {
      handle = await startInspectorServer(device.inspector(codegenInspectorOptions(selectedDevice)), selectedDevice, {
        captureScreenshot: () => device.screenshot().catch(() => undefined) as Promise<Buffer | undefined>,
        performDeviceAction: (action) => runInspectorDeviceAction(device, action),
        performTap: (point) => device.tap(point),
        performSwipe: (gesture) => device.swipe(gesture),
        performDrag: (gesture) => device.drag(gesture),
        installApp: (path) => device.app.install(path),
        performAppAction: async (action, options) => {
          if (action === 'launch' && device.deviceInfo.platform === 'ios') {
            const identifier = requireInspectorAppIdentifier(options.identifier);
            const nextConfig = buildCodegenConfig(selectedDevice, {
              ...parsed,
              platform: selectedDevice.platform,
              deviceId: selectedDevice.id,
              appId: identifier,
              launch: false
            });
            const nextDevice = await createCodegenDevice(runtime, nextConfig, {
              forceIosAppInstall: selectedDevice.platform === 'ios' && hasConfiguredAppPath(nextConfig)
            });
            await nextDevice.app.launch({ app: { bundleId: identifier } });
            const previousDevice = device;
            device = nextDevice;
            await previousDevice.close().catch(() => undefined);
            return {
              device: selectedDevice,
              inspector: nextDevice.inspector(codegenInspectorOptions(selectedDevice))
            };
          }

          await runInspectorAppAction(device, action, options);
        },
        listDevices: () => runtime.listDevices(),
        switchDevice: async (deviceId) => {
          const devices = await runtime.listDevices();
          const next = selectCodegenDevice(devices, deviceId);
          if (!next) {
            throw new Error(`No ready device found for ${deviceId}.`);
          }

          const nextConfig = buildSwitchConfig(next);

          // Fully tear down the current device session BEFORE attaching the
          // next one, so two native-agent sessions never run at once (on iOS
          // two XCUITest runners, each holding a simulator). close() terminates
          // the runner/agent and releases ports, so only one session is live.
          const previousDevice = device;
          const previousSelected = selectedDevice;
          await previousDevice.close().catch(() => undefined);

          try {
            const nextDevice = await createCodegenDevice(runtime, nextConfig, {
              forceIosAppInstall: next.platform === 'ios' && hasConfiguredAppPath(nextConfig)
            });
            device = nextDevice;
            selectedDevice = next;
            return {
              device: next,
              inspector: nextDevice.inspector(codegenInspectorOptions(next))
            };
          } catch (switchError) {
            // The target failed to attach — e.g. an unsigned/incompatible build
            // on a real device, or the app is not installed there. The previous
            // session was already closed to keep memory bounded, so re-attach to
            // it instead of leaving the inspector polling a dead agent. The
            // failure is surfaced via `notice`, but the session stays usable on
            // the device that was working.
            try {
              const revivedConfig = buildSwitchConfig(previousSelected);
              const revived = await createCodegenDevice(runtime, revivedConfig, {
                forceIosAppInstall: previousSelected.platform === 'ios' && hasConfiguredAppPath(revivedConfig)
              });
              device = revived;
              selectedDevice = previousSelected;
              return {
                device: previousSelected,
                inspector: revived.inspector(codegenInspectorOptions(previousSelected)),
                notice: `Switch to ${next.name} failed: ${switchError instanceof Error ? switchError.message : String(switchError)} — stayed on ${previousSelected.name}.`
              };
            } catch {
              // Could not revive the previous device either; report the
              // original failure to the caller.
              throw switchError;
            }
          }
        },
        terminateSession: async () => {
          // "Terminate session" button: fully reclaim resources. Close the
          // active device session first (kills the native agent / XCUITest
          // runner and releases the device, freeing host memory), then power
          // off the virtual device so nothing keeps draining memory. Real
          // devices are left running.
          await device.close().catch(() => undefined);
          await shutdownVirtualDevice(selectedDevice);
        },
        releaseSession: async () => {
          // "Release session" button: close the active device session (kills the
          // native agent / XCUITest runner / Flutter run process, freeing host
          // memory) but leave the emulator/simulator running so it can be reused
          // without a cold boot.
          await device.close().catch(() => undefined);
        },
        onListen: (_port, url) => {
          console.log(`\n${colors.bold('device')}   ${selectedDevice.platform} ${selectedDevice.name} (${selectedDevice.id})`);
          console.log(`${colors.bold('ui')}       ${colors.green('live')} ${colors.dim(url)}`);
          console.log(`${colors.bold('ready')}    ${colors.yellow('pending')} ${colors.dim('the mirror becomes live on the first screen frame; the UI tree can finish loading separately')}`);
          openBrowser(url);
        }
      });
    } catch (err) {
      console.error(`\n${colors.red('Failed to start inspector server:')} ${String(err)}`);
      await device.close().catch(() => undefined);
      process.exitCode = 1;
      return;
    }

    // Guard against re-entrancy: an impatient user mashing Ctrl-C would
    // otherwise fire cleanup() repeatedly, each call re-attaching exit/error
    // listeners to the agent ChildProcess (the MaxListenersExceededWarning) and
    // racing multiple teardown chains.
    let cleaningUp = false;
    const cleanup = async () => {
      if (cleaningUp) {
        return;
      }
      cleaningUp = true;
      handle.close();
      await device.close().catch(() => undefined);
      process.exit(0);
    };
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);
    await new Promise<never>(() => undefined);
    return;
  }

  // ── CLI / JSON path ────────────────────────────────────────────────────────
  const bootstrap = await bootstrapCodegen(runtime, selected, parsed);

  if (parsed.json) {
    console.log(JSON.stringify({
      command: 'codegen',
      selectedDevice: {
        id: bootstrap.selected.id,
        name: bootstrap.selected.name,
        platform: bootstrap.selected.platform,
        kind: bootstrap.selected.kind,
        state: bootstrap.selected.state
      },
      app: {
        launched: bootstrap.launched,
        warning: bootstrap.launchWarning
      },
      tree: {
        nodes: bootstrap.treeNodeCount,
        visibleNodes: bootstrap.visibleNodeCount
      },
      suggestion: bootstrap.suggestion?.code,
      suggestions: bootstrap.suggestions.map((candidate) => ({
        code: candidate.code,
        score: candidate.score
      }))
    }, null, 2));
    await bootstrap.device.close().catch(() => undefined);
    return;
  }

  await bootstrap.device.close().catch(() => undefined);

  printHeader('codegen', 'Playwright-style mobile inspector bootstrap');
  console.log(`\n${colors.bold('device')}   ${bootstrap.selected.platform} ${bootstrap.selected.name} (${bootstrap.selected.id})`);
  console.log(`${colors.bold('mirror')}   ready for inspector frontend attachment`);

  if (bootstrap.launched) {
    console.log(`${colors.bold('app')}      launched on selected device`);
  } else if (bootstrap.launchWarning) {
    console.log(`${colors.bold('app')}      ${colors.yellow('launch skipped')} ${colors.dim(`(${bootstrap.launchWarning})`)}`);
  } else {
    console.log(`${colors.bold('app')}      ${colors.dim('not launched (pass --app or --app-id for automatic launch)')}`);
  }

  console.log(`${colors.bold('tree')}     ${bootstrap.treeNodeCount} nodes (${bootstrap.visibleNodeCount} visible)`);

  if (bootstrap.suggestion) {
    console.log(`${colors.bold('locator')}  ${colors.green(bootstrap.suggestion.code)} ${colors.dim(`score=${bootstrap.suggestion.score}`)}`);
  }

  console.log(`\n${colors.bold('next')} start recording interactions in the inspector UI layer and convert actions into Astur codegen snippets.`);
}

function resolvePlaywrightCliPath(): string {
  // Resolve as if a module at <cwd>/package.json required '@playwright/test' —
  // finds the user's own installed Playwright by searching node_modules
  // upward from the project directory, exactly like `npx` would, but as a
  // synchronous, no-network, no-subprocess module resolution.
  const projectRequire = createRequire(join(process.cwd(), 'package.json'));
  try {
    // '@playwright/test''s package.json "exports" map only allows "./cli"
    // (no .js extension) as a public subpath — ".../cli.js" exists on disk
    // but is not exported, and require.resolve() correctly rejects it.
    return projectRequire.resolve('@playwright/test/cli');
  } catch {
    throw new AsturError(
      'PLAYWRIGHT_NOT_FOUND',
      'Could not resolve @playwright/test from this directory. Install it with ' +
        '`npm install --save-dev @playwright/test` (already a dependency of @astur-mobile/test) and try again.'
    );
  }
}

function runPlaywright(args: string[]): Promise<void> {
  // Spawn Playwright's own entry file directly under the same Node binary
  // Astur is already running on, instead of going through `npx`. `npx` and
  // node_modules/.bin/playwright are BOTH `#!/usr/bin/env node` shebang
  // scripts, so the old `spawn('npx', [...])` chained two separate
  // shebang-driven re-execs (Astur -> npx -> npx's own resolver -> playwright
  // cli.js). Node's posix_spawn-based spawn path (default since ~Node 20,
  // hardened further by 22/24) has a known EINVAL failure class with that
  // kind of nested shebang re-exec on some platforms — it does not reproduce
  // on Node 20 but does on 22/24, matching the observed report exactly.
  // Spawning the resolved .js file directly under process.execPath removes
  // the whole class of bug: one exec, no shell, no shebang indirection, no
  // PATH lookup for `npx` at all — and it is also strictly faster, since it
  // skips npx's own package-resolution overhead on every run.
  const cliPath = resolvePlaywrightCliPath();
  const child = spawn(process.execPath, [cliPath, 'test', ...args], {
    stdio: 'inherit',
    shell: false
  });

  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`Playwright was terminated by ${signal}.`));
        return;
      }

      process.exitCode = code ?? 1;
      resolve();
    });
  });
}

async function writeIfMissing(path: string, contents: string): Promise<void> {
  try {
    await access(path, constants.F_OK);
    console.log(`Skipped existing ${path}`);
    return;
  } catch {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents, 'utf8');
    console.log(`Created ${path}`);
  }
}

function printChecks(checks: DoctorCheck[], options: { verbose?: boolean } = {}): void {
  printHeader('doctor', 'Environment diagnostics');

  for (const [group, groupChecks] of groupChecksByPlatform(checks)) {
    console.log(`\n${colors.dim('◦')} ${colors.bold(group)}`);

    for (const check of groupChecks) {
      const status = renderStatus(check.status);
      const message = options.verbose ? check.message : compactMessage(check.message);
      console.log(`  ${status} ${colors.bold(check.label.padEnd(18))} ${message}`);
      if (!options.verbose && check.message !== message) {
        console.log(`      ${colors.dim('details hidden; run astur doctor --verbose')}`);
      }
      if (check.fix) {
        console.log(`      ${colors.dim('fix')} ${colors.yellow(check.fix)}`);
      }
    }
  }

  const failures = checks.filter((check) => check.status === 'fail').length;
  const warnings = checks.filter((check) => check.status === 'warn').length;
  const skipped = checks.filter((check) => check.status === 'skip').length;
  const skippedSuffix = skipped > 0 ? `, ${skipped} skipped` : '';
  const summary =
    failures > 0
      ? colors.red(`${failures} failed, ${warnings} warning(s)${skippedSuffix}`)
      : warnings > 0
        ? colors.yellow(`${warnings} warning(s)${skippedSuffix}, ready with limits`)
        : skipped > 0
          ? colors.cyan(`${skipped} skipped, ready for supported platforms`)
          : colors.green('all checks passed');

  console.log(`\n${colors.dim('summary')} ${summary}`);
  printNextSteps(checks);
}

function printDevices(devices: DeviceInfo[]): void {
  printHeader('devices', 'Connected devices and available simulators');

  if (!devices.length) {
    console.log(`\n${colors.yellow('No devices found.')}`);
    console.log(colors.dim('Start an Android emulator, connect a device, or install an iOS simulator runtime.'));
    return;
  }

  console.log('');
  for (const device of devices) {
    const version = device.osVersion ? ` ${device.osVersion}` : '';
    const state = renderDeviceState(device.state);
    const platform = device.platform === 'android' ? colors.green('android') : colors.cyan('ios');
    console.log(
      `  ${platform.padEnd(16)} ${colors.dim(device.kind.padEnd(9))} ${state} ${colors.dim(device.id)} ${device.name}${version}`
    );
  }
}

function help(): void {
  printHeader('cli', 'Native mobile automation');
  console.log(`
${colors.bold('Usage')}
  astur doctor       Check Android, iOS, and agent prerequisites
  astur doctor --verbose
  astur devices      List connected devices and available simulators
  astur init         Create starter Playwright config and test interactively
  astur init --yes   Create starter files with Android emulator defaults
  astur codegen      Bootstrap runtime-backed inspector/codegen session
  astur screenshot   Capture the screen of a connected device to a PNG
  astur test [args]  Run Playwright Test
  astur inspect      Alias for astur codegen
`);
}

function printCodegenHelp(): void {
  printHeader('codegen', 'Playwright-style mobile inspector bootstrap');
  console.log(`
${colors.bold('Usage')}
  astur codegen [options]

${colors.bold('Options')}
  --android            Target Android devices only
  --ios                Target iOS devices only
  --emulator           Target Android emulators only
  --simulator          Target iOS simulators only
  --real               Target real devices only
  --platform <name>    Explicit platform: android or ios
  --device <id>        Prefer a specific device id/UDID
  --app <path>         App path to install/use for launch (.apk, .app, .ipa)
  --app-id <id>        Installed package (Android) or bundle id (iOS)
  --launch-timeout <ms>
                       How long to wait for the device agent to start
  --ui                 Open Astur Inspector UI (default)
  --no-ui              Print CLI summary only
  --no-launch          Skip app launch even if app metadata is available
  --json               Print machine-readable bootstrap output
  -h, --help           Show this help
`);
}

function printHeader(command: string, subtitle: string): void {
  console.log(`${colors.cyan('Astur')} ${colors.dim('›')} ${colors.bold(command)}`);
  console.log(colors.dim(subtitle));
}

function groupChecksByPlatform(checks: DoctorCheck[]): Array<[string, DoctorCheck[]]> {
  const groups = new Map<string, DoctorCheck[]>();

  for (const check of checks) {
    const key = check.id.startsWith('android.')
      ? 'Android'
      : check.id.startsWith('ios.')
        ? 'iOS'
        : 'General';
    groups.set(key, [...(groups.get(key) ?? []), check]);
  }

  return [...groups.entries()];
}

function renderStatus(status: DoctorCheck['status']): string {
  switch (status) {
    case 'pass':
      return colors.green('✓ PASS');
    case 'warn':
      return colors.yellow('⚠ WARN');
    case 'fail':
      return colors.red('✕ FAIL');
    case 'skip':
      return colors.cyan('• SKIP');
  }
}

function renderDeviceState(state: DeviceInfo['state']): string {
  switch (state) {
    case 'online':
    case 'booted':
      return colors.green(state.padEnd(8));
    case 'offline':
    case 'unauthorized':
      return colors.red(state.padEnd(8));
    case 'shutdown':
      return colors.yellow(state.padEnd(8));
    case 'unknown':
      return colors.dim(state.padEnd(8));
  }
}

function compactMessage(message: string): string {
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  return lines[0] ?? message;
}

function printNextSteps(checks: DoctorCheck[]): void {
  const actionable = checks.filter((check) => check.status !== 'pass' && check.fix);
  if (!actionable.length) {
    return;
  }

  console.log(`\n${colors.bold('next steps')}`);
  for (const [index, check] of actionable.entries()) {
    console.log(`  ${index + 1}. ${colors.bold(check.label)}: ${check.fix}`);
  }
}

function supportsLocalIos(): boolean {
  return process.platform === 'darwin';
}

function parseCodegenArgs(args: string[]): CodegenArgs {
  const parsed: CodegenArgs = {
    help: false,
    json: false,
    ui: true,
    launch: true
  };

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];

    switch (token) {
      case '-h':
      case '--help':
        parsed.help = true;
        break;
      case '--json':
        parsed.json = true;
        parsed.ui = false;
        break;
      case '--ui':
        parsed.ui = true;
        break;
      case '--no-ui':
        parsed.ui = false;
        break;
      case '--launch':
        parsed.launch = true;
        break;
      case '--no-launch':
        parsed.launch = false;
        break;
      case '--android':
        parsed.platform = 'android';
        break;
      case '--ios':
        parsed.platform = 'ios';
        break;
      case '--emulator':
        parsed.platform = 'android';
        parsed.deviceKind = 'emulator';
        break;
      case '--simulator':
        parsed.platform = 'ios';
        parsed.deviceKind = 'simulator';
        break;
      case '--real':
        parsed.deviceKind = 'real';
        break;
      case '--platform': {
        const value = args[index + 1];
        if (!value) {
          throw new Error('--platform requires a value: android or ios');
        }

        if (value !== 'android' && value !== 'ios') {
          throw new Error(`Unsupported --platform value: ${value}`);
        }

        parsed.platform = value;
        index += 1;
        break;
      }
      case '--device': {
        const value = args[index + 1];
        if (!value) {
          throw new Error('--device requires a value');
        }

        parsed.deviceId = value;
        index += 1;
        break;
      }
      case '--app': {
        const value = args[index + 1];
        if (!value) {
          throw new Error('--app requires a value');
        }

        parsed.appPath = value;
        index += 1;
        break;
      }
      case '--app-id': {
        const value = args[index + 1];
        if (!value) {
          throw new Error('--app-id requires a value');
        }

        parsed.appId = value;
        index += 1;
        break;
      }
      case '--launch-timeout': {
        const value = args[index + 1];
        const ms = Number(value);
        if (!value || !Number.isInteger(ms) || ms <= 0) {
          throw new Error(`--launch-timeout takes a whole number of milliseconds, got ${value ?? 'nothing'}`);
        }

        parsed.launchTimeout = ms;
        index += 1;
        break;
      }
      default:
        if (token.startsWith('-')) {
          throw new Error(`Unknown codegen option: ${token}`);
        }

        throw new Error(`Unexpected positional argument for codegen: ${token}`);
    }
  }

  return parsed;
}

function selectCodegenDevice(
  devices: DeviceInfo[],
  deviceId?: string,
  deviceKind?: DeviceKind
): DeviceInfo | undefined {
  const isReady = (device: DeviceInfo) => device.state === 'online' || device.state === 'booted';
  const isSelectable = (device: DeviceInfo) => isReady(device) || (deviceKind === 'simulator' && device.state === 'shutdown');
  const matchesKind = (device: DeviceInfo) => !deviceKind || device.kind === deviceKind;

  if (deviceId) {
    // An explicit device id is the most specific intent, so it ignores the
    // launch-time --simulator/--real/--emulator kind filter. Without this the
    // inspector could not switch across kinds/platforms: switching from an iOS
    // simulator to an online Android emulator failed with "No ready device
    // found", because the pinned 'simulator' kind rejected the emulator.
    // Selectability is based on the target's own kind — a shutdown iOS
    // simulator can still be chosen (Astur boots it); other kinds must be
    // online/booted.
    return devices.find(
      (device) =>
        device.id === deviceId &&
        (isReady(device) || (device.kind === 'simulator' && device.state === 'shutdown'))
    );
  }

  return devices.find((device) => matchesKind(device) && isReady(device))
    ?? devices.find((device) => matchesKind(device) && isSelectable(device));
}

async function bootstrapCodegen(runtime: AsturRuntime, selected: DeviceInfo, parsed: CodegenArgs): Promise<CodegenBootstrap> {
  const config = buildCodegenConfig(selected, parsed);
  const device = await runtime.createDevice(config);

  let launched = false;
  let launchWarning: string | undefined;

  try {
    if (parsed.launch && config.app) {
      await device.app.launch();
      launched = true;
    } else if (parsed.launch && !config.app) {
      launchWarning = 'no app was provided';
    }

    const inspector = device.inspector({ pollIntervalMs: 500 });
    const update = await firstTreeUpdate(inspector);
    const nodes = flattenTree(update.root);
    const locatorContext = await bestLocatorContext(device, update.root);

    return {
      selected,
      launched,
      launchWarning,
      tree: update.root,
      treeNodeCount: nodes.length,
      visibleNodeCount: nodes.filter((node) => node.visible).length,
      suggestions: locatorContext?.suggestions ?? [],
      suggestion: locatorContext?.suggestions[0],
      device
    };
  } catch (err) {
    await device.close().catch(() => undefined);
    throw err;
  }
}

function buildCodegenConfig(selected: DeviceInfo, parsed: CodegenArgs): AsturConfig {
  // An iOS app passed with --app names itself: the driver reads the bundle id
  // from it. A default (the demo app, or an id left in the environment) would
  // launch some other app than the one just installed.
  const appId = parsed.appId
    ?? (selected.platform === 'ios' && parsed.appPath ? undefined : defaultCodegenAppId(selected.platform));
  const config: AsturConfig = {
    platform: selected.platform,
    device: selected.platform === 'ios'
      // Pinning the kind keeps a simulator on the simulator path even when
      // Xcode also lists it as a connected device.
      ? { id: selected.id, kind: selected.kind }
      : { id: selected.id }
  };
  if (parsed.launchTimeout) {
    config.agent = { launchTimeout: parsed.launchTimeout };
  }

  if (!parsed.appPath && !appId) {
    return config;
  }

  if (selected.platform === 'android') {
    config.app = {
      path: parsed.appPath,
      packageName: appId
    };
    return config;
  }

  config.app = {
    path: parsed.appPath,
    bundleId: appId
  };
  config.timeout = 60_000;
  config.agent = {
    mode: 'required',
    install: true,
    legacyFallback: 'never',
    launchTimeout: parsed.launchTimeout ?? 60_000,
    commandTimeout: 20_000
  };
  return config;
}

function printCodegenPreparation(selected: DeviceInfo, config: AsturConfig): void {
  const details = codegenPreparationDetails(selected, config);
  console.log(`\n${colors.bold('status')}   ${colors.yellow('preparing')} ${details.title}`);
  for (const detail of details.notes) {
    console.log(`         ${colors.dim(detail)}`);
  }
}

function codegenPreparationDetails(
  selected: DeviceInfo,
  config: AsturConfig
): { title: string; notes: string[] } {
  if (selected.platform === 'ios') {
    const notes = [
      'Astur is installing/starting the bundled XCUITest agent and preparing the app.',
      'The mirror becomes usable after the first screen frame; the UI tree may continue loading separately.'
    ];

    if (selected.kind === 'real') {
      notes.unshift('First real-device runs can take a few minutes while Xcode builds and signs the agent.');
    }

    if (!config.app) {
      notes.push('No app was provided, so Astur will inspect the currently available device state.');
    }

    return {
      title: selected.kind === 'real' ? 'iOS real device' : 'iOS simulator',
      notes
    };
  }

  return {
    title: selected.kind === 'emulator' ? 'Android emulator' : 'Android device',
    notes: [
      'Astur is connecting to the device, preparing automation services, and launching the app when configured.',
      'The mirror becomes usable after the first screen frame; the UI tree may continue loading separately.'
    ]
  };
}

function codegenInspectorOptions(device: DeviceInfo): { pollIntervalMs: number } {
  return {
    pollIntervalMs: device.platform === 'ios' ? 2_000 : 500
  };
}

function formatCodegenConnectionError(error: unknown): string {
  if (!(error instanceof AsturError)) {
    return error instanceof Error ? error.message : String(error);
  }

  const lines = [`${error.code}: ${error.message}`];
  const details = isRecord(error.details) ? error.details : undefined;
  const bundleId = typeof details?.bundleId === 'string' ? details.bundleId : undefined;

  switch (error.code) {
    case 'IOS_APP_INSTALL_SIGNATURE_INVALID':
      lines.push(
        'Fix: rebuild or re-sign the IPA with a non-expired provisioning profile that includes this iPhone UDID, then run codegen again.'
      );
      break;
    case 'IOS_APP_SIGNATURE_NOT_TRUSTED':
      lines.push(
        'Fix: install an IPA signed for this iPhone UDID, trust the developer profile on the phone, and make sure --app-id matches the IPA bundle id.'
      );
      if (bundleId) {
        lines.push(`Bundle id: ${bundleId}`);
      }
      break;
    case 'IOS_DEVELOPMENT_TEAM_REQUIRED':
      lines.push('Fix: set ASTUR_IOS_DEVELOPMENT_TEAM to your Apple development team id, then run codegen again.');
      break;
    case 'IOS_SIGNING_KEYCHAIN_LOCKED':
      lines.push('Fix: unlock the macOS login keychain or allow codesign/Xcode access to the Apple Development certificate.');
      break;
    case 'IOS_AGENT_HOST_REQUIRED':
      lines.push('Fix: set ASTUR_IOS_AGENT_HOST to a Mac IP address reachable by the iPhone.');
      break;
  }

  const commandOutput = typeof details?.commandOutput === 'string' ? details.commandOutput.trim() : '';
  if (commandOutput) {
    const tail = commandOutput.split(/\r?\n/).slice(-12).join('\n');
    lines.push(`${colors.dim('install output:')}\n${tail}`);
  }

  const xcodebuildOutput = typeof details?.xcodebuildOutput === 'string' ? details.xcodebuildOutput.trim() : '';
  if (xcodebuildOutput) {
    const tail = xcodebuildOutput.split(/\r?\n/).slice(-12).join('\n');
    lines.push(`${colors.dim('xcodebuild tail:')}\n${tail}`);
  }

  return lines.join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function createCodegenDevice(
  runtime: AsturRuntime,
  config: AsturConfig,
  options: { forceIosAppInstall?: boolean } = {}
): Promise<AsturDevice> {
  if (!options.forceIosAppInstall || config.platform !== 'ios') {
    return runtime.createDevice(config);
  }

  const previous = process.env.ASTUR_IOS_APP_FORCE_INSTALL;
  process.env.ASTUR_IOS_APP_FORCE_INSTALL = '1';
  try {
    return await runtime.createDevice(config);
  } finally {
    if (previous === undefined) {
      delete process.env.ASTUR_IOS_APP_FORCE_INSTALL;
    } else {
      process.env.ASTUR_IOS_APP_FORCE_INSTALL = previous;
    }
  }
}

function hasConfiguredAppPath(config: AsturConfig): boolean {
  return typeof config.app === 'string'
    ? config.app.length > 0
    : Boolean(config.app?.path);
}

function appPathMatchesDevice(appPath: string | undefined, device: DeviceInfo): boolean {
  // The install artifact differs by target: Android uses .apk; an iOS simulator
  // uses a simulator-built .app; a real iOS device needs a signed .ipa. A path
  // built for one target must not be installed on another — e.g. a simulator
  // .app cannot be installed on a real iPhone.
  if (!appPath) {
    return false;
  }
  const lower = appPath.toLowerCase();
  if (device.platform === 'android') {
    return lower.endsWith('.apk');
  }
  if (device.kind === 'real') {
    return lower.endsWith('.ipa');
  }
  return lower.endsWith('.app');
}

function shutdownVirtualDevice(info: DeviceInfo): Promise<void> {
  // Power off virtual devices so their memory is fully reclaimed when a session
  // is terminated. Real devices are never powered off by Astur.
  if (info.kind === 'emulator') {
    return runDeviceCommand('adb', ['-s', info.id, 'emu', 'kill']);
  }
  if (info.kind === 'simulator') {
    return runDeviceCommand('xcrun', ['simctl', 'shutdown', info.id]);
  }
  return Promise.resolve();
}

function runDeviceCommand(command: string, args: string[]): Promise<void> {
  // Best-effort: resolve regardless of outcome so a missing binary or an
  // already-shutdown device never throws out of the terminate path.
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'ignore' });
    child.on('error', () => resolve());
    child.on('close', () => resolve());
  });
}

function defaultCodegenAppId(platform: PlatformName): string | undefined {
  if (process.env.ASTUR_CODEGEN_APP_ID) {
    return process.env.ASTUR_CODEGEN_APP_ID;
  }

  if (platform === 'android') {
    return process.env.ASTUR_ANDROID_PACKAGE_NAME ?? process.env.ASTUR_ANDROID_APP_ID;
  }

  return process.env.ASTUR_IOS_BUNDLE_ID
    ?? process.env.ASTUR_AUT_BUNDLE_ID
    ?? 'com.astur.demo';
}

async function runInspectorDeviceAction(device: AsturDevice, action: InspectorDeviceAction): Promise<void> {
  switch (action) {
    case 'refresh':
    case 'tree.refresh':
      return;
    case 'orientation.portrait':
      await device.orientation.portrait();
      return;
    case 'orientation.landscape':
      await device.orientation.landscape();
      return;
    case 'keyboard.dismiss':
      await device.keyboard.dismiss();
      return;
    case 'device.lock':
      await device.system.lock();
      return;
    case 'device.unlock':
      await device.system.unlock();
      return;
    case 'navigation.back':
      await device.navigation.back();
      return;
    case 'navigation.home':
      await device.navigation.home();
      return;
    case 'navigation.recents':
      await device.navigation.recentApps();
      return;
  }
}

async function runInspectorAppAction(
  device: AsturDevice,
  action: InspectorAppActionKind,
  options: { identifier?: string; permission?: string }
): Promise<void> {
  switch (action) {
    case 'launch': {
      const identifier = requireInspectorAppIdentifier(options.identifier);
      await device.app.launch({
        app: device.deviceInfo.platform === 'android'
          ? { packageName: identifier }
          : { bundleId: identifier }
      });
      return;
    }
    case 'clearData':
      await device.app.clearData(requireInspectorAppIdentifier(options.identifier));
      return;
    case 'clearCache':
      await device.app.clearCache(requireInspectorAppIdentifier(options.identifier));
      return;
    case 'grantPermission':
      await device.permissions.grant(
        requireInspectorPermission(options.permission),
        requireInspectorAppIdentifier(options.identifier)
      );
      return;
    case 'revokePermission':
      await device.permissions.revoke(
        requireInspectorPermission(options.permission),
        requireInspectorAppIdentifier(options.identifier)
      );
      return;
  }
}

function requireInspectorAppIdentifier(identifier: string | undefined): string {
  const value = identifier?.trim();
  if (!value) {
    throw new Error('Package or bundle id is required.');
  }

  return value;
}

function requireInspectorPermission(permission: string | undefined): string {
  const value = permission?.trim();
  if (!value) {
    throw new Error('Permission is required.');
  }

  return value;
}

async function firstTreeUpdate(inspector: {
  subscribeTree(options?: { maxUpdates?: number }): AsyncIterable<{ root: MobileElementSnapshot }>;
}): Promise<{ root: MobileElementSnapshot }> {
  for await (const update of inspector.subscribeTree({ maxUpdates: 1 })) {
    return update;
  }

  throw new Error('Failed to receive an initial UI tree update for codegen bootstrap.');
}

async function bestLocatorContext(
  device: {
    suggestLocators(selector: ElementSelector): Promise<LocatorSuggestion[]>;
  },
  root: MobileElementSnapshot
): Promise<{ suggestions: LocatorSuggestion[] } | undefined> {
  const target = flattenTree(root).find((node) => {
    return node.visible
      && node.enabled
      && node.type !== 'android.root'
      && node.type !== 'ios.root'
      && Boolean(node.id || node.label || node.text);
  });

  if (!target) {
    return undefined;
  }

  const selector = selectorFromNode(target);
  if (!selector) {
    return undefined;
  }

  const suggestions = await device.suggestLocators(selector);
  if (!suggestions.length) {
    return undefined;
  }

  return { suggestions };
}

function openBrowser(url: string): void {
  openExternal(url);
}

function selectorFromNode(node: MobileElementSnapshot): ElementSelector | undefined {
  if (node.id) {
    return {
      strategy: 'id',
      value: node.id,
      exact: true
    };
  }

  if (node.label) {
    return {
      strategy: 'accessibility',
      value: node.label,
      exact: true
    };
  }

  if (node.text) {
    return {
      strategy: 'text',
      value: node.text,
      exact: true
    };
  }

  return undefined;
}

function flattenTree(root: MobileElementSnapshot): MobileElementSnapshot[] {
  return [root, ...root.children.flatMap((child) => flattenTree(child))];
}

function createIosSkipCheck(): DoctorCheck {
  const host = hostName();
  return {
    id: 'ios.platform',
    label: 'iOS platform',
    status: 'skip',
    message: `Local iOS automation requires macOS with Xcode. Current host is ${host}.`,
    fix: 'Use macOS for iOS simulators/devices, or use Android-only checks on this host.'
  };
}

function hostName(): string {
  switch (process.platform) {
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    case 'darwin':
      return 'macOS';
    default:
      return process.platform;
  }
}

const shouldColor = process.env.NO_COLOR === undefined && process.stdout.isTTY;

const colors = {
  bold: (value: string) => color(value, '1'),
  dim: (value: string) => color(value, '2'),
  green: (value: string) => color(value, '32'),
  yellow: (value: string) => color(value, '33'),
  red: (value: string) => color(value, '31'),
  cyan: (value: string) => color(value, '36')
};

function color(value: string, code: string): string {
  return shouldColor ? `\u001b[${code}m${value}\u001b[0m` : value;
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) {
    return false;
  }

  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1];
  }
}

export const __testing = {
  printChecks,
  buildInitFiles,
  defaultInitAnswers,
  initTargetChoices,
  parseCodegenArgs,
  selectCodegenDevice,
  buildCodegenConfig,
  codegenPreparationDetails,
  resolvePlaywrightCliPath,
  runPlaywright,
  inspectorServer: inspectorServerTesting
};

if (isDirectEntry()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
