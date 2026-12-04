import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlutterProcess } from '../packages/android/src/flutter/process.js';
import { apkDartSdk, resolveFlutterPath } from '../packages/android/src/flutter/sdk.js';
import { kernelHeader, writeZip } from './support/zip.js';

const KERNEL = 'assets/flutter_assets/kernel_blob.bin';
// Dart SDK revisions; a kernel file records the first ten characters.
const DART_A = 'd684a576a6aa954ae107a03b2b4e1d61c3bebe93';
const DART_B = '416e33b0ffaef062a60ec966bb8c82ed2b83f128';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'astur-flutter-'));
  vi.stubEnv('ASTUR_FLUTTER_PATH', '');
  vi.stubEnv('FLUTTER_ROOT', '');
  vi.stubEnv('HOME', join(dir, 'home'));
  vi.stubEnv('PATH', '');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function executable(path: string, script: string): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * A stand-in Flutter SDK at `root`: `bin/flutter` logs its arguments to
 * `<root>/calls.log`, runs `pub` or `run` as scripted, and the SDK reports the
 * given Flutter version and Dart revision the way a real one does.
 */
function fakeSdk(
  root: string,
  options: { dart?: string; version?: string; pub?: string; run?: string } = {}
): string {
  mkdirSync(join(root, 'bin', 'cache', 'dart-sdk'), { recursive: true });
  if (options.dart) {
    writeFileSync(join(root, 'bin', 'cache', 'dart-sdk', 'revision'), `${options.dart}\n`);
  }
  writeFileSync(join(root, 'bin', 'cache', 'flutter.version.json'), JSON.stringify({ frameworkVersion: options.version ?? '3.44.2' }));
  return executable(
    join(root, 'bin', 'flutter'),
    [
      `echo "$*" >> "${join(root, 'calls.log')}"`,
      `if [ "$1" = "pub" ]; then ${options.pub ?? 'exit 0'}; exit $?; fi`,
      options.run ?? 'exit 1'
    ].join('\n')
  );
}

function calls(root: string): string[] {
  try {
    return readFileSync(join(root, 'calls.log'), 'utf8').trim().split('\n');
  } catch {
    return [];
  }
}

function debugApk(path: string, dartRevision: string): string {
  writeZip(path, [
    { name: 'AndroidManifest.xml', data: Buffer.from('<manifest/>') },
    { name: 'lib/arm64-v8a/libflutter.so', data: Buffer.alloc(4096, 1) },
    { name: KERNEL, data: Buffer.concat([kernelHeader(dartRevision.slice(0, 10)), Buffer.alloc(200_000, 7)]) }
  ]);
  return path;
}

describe('apkDartSdk', () => {
  it('reads the Dart SDK that built a debug APK from its kernel file', () => {
    expect(apkDartSdk(debugApk(join(dir, 'app.apk'), DART_A))).toBe('d684a576a6');
  });

  it('reads a kernel file that is stored rather than deflated', () => {
    const apk = join(dir, 'stored.apk');
    writeZip(apk, [{ name: KERNEL, data: kernelHeader('416e33b0ff'), store: true }]);

    expect(apkDartSdk(apk)).toBe('416e33b0ff');
  });

  it('says nothing for an APK without a kernel file, such as a profile build, or for a file that is not a zip', () => {
    const profile = join(dir, 'profile.apk');
    writeZip(profile, [{ name: 'lib/arm64-v8a/libapp.so', data: Buffer.alloc(100) }]);
    writeFileSync(join(dir, 'broken.apk'), 'not a zip');

    expect(apkDartSdk(profile)).toBeUndefined();
    expect(apkDartSdk(join(dir, 'broken.apk'))).toBeUndefined();
    expect(apkDartSdk(join(dir, 'missing.apk'))).toBeUndefined();
  });

  it('ignores a kernel file from a locally built engine, which has no SDK hash', () => {
    const apk = join(dir, 'local.apk');
    writeZip(apk, [{ name: KERNEL, data: kernelHeader('0000000000') }]);

    expect(apkDartSdk(apk)).toBeUndefined();
  });
});

describe('resolveFlutterPath', () => {
  it('picks the installed Flutter whose Dart SDK built the APK, over the one on PATH', () => {
    // A debug APK can only be driven by the Flutter that built it: any other
    // one compiles expressions the app's VM rejects.
    const built = fakeSdk(join(dir, 'home', 'development', 'flutter'), { dart: DART_A });
    fakeSdk(join(dir, 'brew'), { dart: DART_B, version: '3.47.8' });
    vi.stubEnv('PATH', join(dir, 'brew', 'bin'));

    expect(resolveFlutterPath(undefined, debugApk(join(dir, 'app.apk'), DART_A))).toBe(built);
  });

  it('prefers the flutter on PATH when the APK does not say which SDK built it', () => {
    fakeSdk(join(dir, 'home', 'development', 'flutter'), { dart: DART_A });
    const onPath = fakeSdk(join(dir, 'brew'), { dart: DART_B });
    vi.stubEnv('PATH', [join(dir, 'empty'), join(dir, 'brew', 'bin')].join(delimiter));

    expect(resolveFlutterPath()).toBe(onPath);
    expect(resolveFlutterPath(undefined, join(dir, 'missing.apk'))).toBe(onPath);
  });

  it('prefers the flutter on PATH when no installed Flutter built the APK', () => {
    fakeSdk(join(dir, 'home', 'development', 'flutter'), { dart: DART_A });
    const onPath = fakeSdk(join(dir, 'brew'), { dart: DART_B });
    vi.stubEnv('PATH', join(dir, 'brew', 'bin'));

    expect(resolveFlutterPath(undefined, debugApk(join(dir, 'app.apk'), '0123456789abcdef'))).toBe(onPath);
  });

  it('prefers the flutter on PATH over FLUTTER_ROOT', () => {
    fakeSdk(join(dir, 'root'));
    const onPath = fakeSdk(join(dir, 'brew'));
    vi.stubEnv('FLUTTER_ROOT', join(dir, 'root'));
    vi.stubEnv('PATH', join(dir, 'brew', 'bin'));

    expect(resolveFlutterPath()).toBe(onPath);
  });

  it('falls back to FLUTTER_ROOT, then common install folders, when PATH has no flutter', () => {
    const home = fakeSdk(join(dir, 'home', 'development', 'flutter'));
    expect(resolveFlutterPath()).toBe(home);

    const root = fakeSdk(join(dir, 'root'));
    vi.stubEnv('FLUTTER_ROOT', join(dir, 'root'));
    expect(resolveFlutterPath()).toBe(root);
  });

  it('skips a PATH entry that is a folder or not executable', () => {
    mkdirSync(join(dir, 'a', 'flutter'), { recursive: true });
    mkdirSync(join(dir, 'b'));
    writeFileSync(join(dir, 'b', 'flutter'), '#!/bin/sh\n');
    const usable = executable(join(dir, 'c', 'flutter'), 'exit 0');
    vi.stubEnv('PATH', [join(dir, 'a'), join(dir, 'b'), join(dir, 'c')].join(delimiter));

    expect(resolveFlutterPath()).toBe(usable);
  });

  it('uses ASTUR_FLUTTER_PATH as given, even when it does not exist', () => {
    // Quietly running some other SDK would hide the typo; spawning the missing
    // path fails with an error that names it.
    fakeSdk(join(dir, 'brew'));
    vi.stubEnv('PATH', join(dir, 'brew', 'bin'));
    vi.stubEnv('ASTUR_FLUTTER_PATH', join(dir, 'missing', 'flutter'));

    expect(resolveFlutterPath()).toBe(join(dir, 'missing', 'flutter'));
  });

  it('lets an explicit path win over ASTUR_FLUTTER_PATH', () => {
    vi.stubEnv('ASTUR_FLUTTER_PATH', join(dir, 'env', 'flutter'));

    expect(resolveFlutterPath(join(dir, 'explicit', 'flutter'))).toBe(join(dir, 'explicit', 'flutter'));
  });

  it('resolves a relative ASTUR_FLUTTER_PATH against the current folder, not the Flutter project', () => {
    // `flutter run` is spawned with the project as its cwd, which would resolve
    // a relative path somewhere else.
    vi.stubEnv('ASTUR_FLUTTER_PATH', join('sdk', 'bin', 'flutter'));

    expect(resolveFlutterPath()).toBe(join(process.cwd(), 'sdk', 'bin', 'flutter'));
  });

  it('leaves a bare command name for PATH lookup', () => {
    vi.stubEnv('ASTUR_FLUTTER_PATH', 'flutter');

    expect(resolveFlutterPath()).toBe('flutter');
  });
});

describe('FlutterProcess start', () => {
  type StartError = Error & { code?: string; details?: Record<string, unknown> };
  const project = () => join(dir, 'app');

  function writePackageConfig(flutterRoot: string, at = project()): void {
    mkdirSync(join(at, '.dart_tool'), { recursive: true });
    writeFileSync(
      join(at, '.dart_tool', 'package_config.json'),
      JSON.stringify({ configVersion: 2, packages: [], flutterRoot: pathToFileURL(flutterRoot).href })
    );
  }

  async function failedStart(options: {
    flutterPath?: string;
    apkPath?: string;
    launchTimeoutMs?: number;
  }): Promise<{ flutter: FlutterProcess; error: StartError }> {
    mkdirSync(project(), { recursive: true });
    writeFileSync(join(project(), 'pubspec.yaml'), 'name: app\n');
    const flutter = new FlutterProcess({
      projectPath: project(),
      apkPath: options.apkPath ?? join(dir, 'app.apk'),
      deviceId: 'emulator-5554',
      flutterPath: options.flutterPath,
      launchTimeoutMs: options.launchTimeoutMs ?? 10_000
    });
    const error = await flutter.start().then(
      () => {
        throw new Error('start() should have failed');
      },
      (failure: unknown) => failure as StartError
    );
    return { flutter, error };
  }

  async function startFailure(options: Parameters<typeof failedStart>[0]): Promise<StartError> {
    const { flutter, error } = await failedStart(options);
    await flutter.stop();
    return error;
  }

  const COMPILE_ERROR = [
    "echo \"lib/src/gestures/binding.dart:324:40: Error: 'HitTestRequest' isn't a type.\"",
    'exit 1'
  ].join('\n');

  it('fails at once when the Flutter it was told to run did not build the APK, and names the one that did', async () => {
    const built = fakeSdk(join(dir, 'sdk-a'), { dart: DART_A, version: '3.44.2' });
    const told = fakeSdk(join(dir, 'sdk-b'), { dart: DART_B, version: '3.47.8' });
    vi.stubEnv('PATH', join(dir, 'sdk-a', 'bin'));
    writePackageConfig(join(dir, 'sdk-b'));

    const error = await startFailure({ flutterPath: told, apkPath: debugApk(join(dir, 'app.apk'), DART_A) });

    expect(error.code).toBe('FLUTTER_SDK_MISMATCH');
    expect(error.message).toContain(`Flutter 3.47.8 (${told})`);
    expect(error.message).toContain(`Flutter 3.44.2 at ${built}`);
    expect(calls(join(dir, 'sdk-b'))).toEqual([]);
  });

  it('runs flutter pub get with the same SDK when the project was resolved by another one', async () => {
    const flutter = fakeSdk(join(dir, 'sdk-a'), { dart: DART_A, run: COMPILE_ERROR });
    writePackageConfig(join(dir, 'sdk-b'));

    await startFailure({ flutterPath: flutter, apkPath: debugApk(join(dir, 'app.apk'), DART_A) });

    expect(calls(join(dir, 'sdk-a'))).toEqual(['pub get', expect.stringMatching(/^run --use-application-binary=/)]);
  });

  it('runs flutter pub get when the project has never been resolved', async () => {
    const flutter = fakeSdk(join(dir, 'sdk-a'), { dart: DART_A });

    await startFailure({ flutterPath: flutter });

    expect(calls(join(dir, 'sdk-a'))[0]).toBe('pub get');
  });

  it('leaves the packages alone when the SDK it runs resolved them, here or in a parent workspace', async () => {
    const flutter = fakeSdk(join(dir, 'sdk-a'), { dart: DART_A });
    writePackageConfig(join(dir, 'sdk-a'), dir);

    await startFailure({ flutterPath: flutter });

    expect(calls(join(dir, 'sdk-a'))).toEqual([expect.stringMatching(/^run /)]);
  });

  it('reports a failed flutter pub get with its output', async () => {
    const flutter = fakeSdk(join(dir, 'sdk-a'), { pub: 'echo "Because app depends on missing_pkg, version solving failed."; exit 65' });

    const error = await startFailure({ flutterPath: flutter });

    expect(error.code).toBe('FLUTTER_PUB_GET_FAILED');
    expect(error.message).toContain(flutter);
    expect(error.message).toContain('version solving failed');
  });

  it('gives up on a flutter pub get that hangs, even if a process it started holds its output open', async () => {
    // flutter hands `pub get` to a child process, which outlives a kill of flutter itself.
    const flutter = fakeSdk(join(dir, 'sdk-a'), { pub: '/bin/sleep 5 & wait' });

    const started = Date.now();
    const error = await startFailure({ flutterPath: flutter, launchTimeoutMs: 300 });

    expect(error.code).toBe('FLUTTER_PUB_GET_FAILED');
    expect(error.message).toContain('timed out');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('names the flutter it ran when flutter run exits early', async () => {
    const flutter = fakeSdk(join(dir, 'sdk'), { run: 'echo "Error launching application"\nexit 1' });
    writePackageConfig(join(dir, 'sdk'));

    const error = await startFailure({ flutterPath: flutter });

    expect(error.code).toBe('FLUTTER_RUN_EXITED');
    expect(error.message).toContain(flutter);
    expect(error.details).toMatchObject({ flutterPath: flutter });
  });

  it('reports a Dart compile error as one, not as a failed install', async () => {
    const flutter = fakeSdk(join(dir, 'sdk'), { run: COMPILE_ERROR });
    writePackageConfig(join(dir, 'sdk'));

    const error = await startFailure({ flutterPath: flutter });

    expect(error.message).toMatch(/didn't compile/);
    expect(error.message).not.toMatch(/install or launch failed/);
  });

  it('stops at once when flutter run has already exited', async () => {
    const flutter = fakeSdk(join(dir, 'sdk'));
    writePackageConfig(join(dir, 'sdk'));
    const { flutter: process } = await failedStart({ flutterPath: flutter });

    const stopping = Date.now();
    await process.stop();

    expect(Date.now() - stopping).toBeLessThan(1_000);
  });
});
