import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants as zlibConstants, inflateRawSync } from 'node:zlib';

/**
 * Finds the Flutter SDK for a Flutter Android session.
 *
 * A debug APK can only be driven by the Flutter that built it: Astur evaluates
 * Dart in the running app, and the app's VM rejects code compiled by any other
 * Dart SDK ("Kernel isolate returned ill-formed kernel"). The project's packages
 * must come from that SDK too, or `flutter run` fails to compile the app.
 */

export interface FlutterSdk {
  root: string;
  /** First ten characters of the Dart SDK revision, as a kernel file records it. */
  dartSdk?: string;
  version?: string;
}

const KERNEL_ENTRY = 'assets/flutter_assets/kernel_blob.bin';
const KERNEL_MAGIC = 0x90abcdef;

/**
 * Reads which Dart SDK built a debug APK, from the header of its kernel file:
 * magic, format version, then the SDK hash. Profile and release builds have no
 * kernel file, and a locally built engine writes a zero hash; both give
 * undefined, as does anything that isn't a readable APK.
 */
export function apkDartSdk(apkPath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(apkPath, 'r');
    const head = readZipEntryStart(fd, KERNEL_ENTRY, 64);
    if (!head || head.length < 18 || head.readUInt32BE(0) !== KERNEL_MAGIC) {
      return undefined;
    }
    const hash = head.toString('latin1', 8, 18);
    return /^[0-9a-f]{10}$/.test(hash) && hash !== '0000000000' ? hash : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/** Returns at least the first `length` bytes of a ZIP entry, without reading the rest. */
function readZipEntryStart(fd: number, name: string, length: number): Buffer | undefined {
  const size = fstatSync(fd).size;
  // The end-of-central-directory record is the last 22 bytes, plus a comment of up to 64 KiB.
  const tailLength = Math.min(size, 22 + 0xffff);
  const tail = read(fd, size - tailLength, tailLength);
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) {
    return undefined;
  }
  const directory = read(fd, tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12));

  for (let at = 0; at + 46 <= directory.length && directory.readUInt32LE(at) === 0x02014b50;) {
    const method = directory.readUInt16LE(at + 10);
    const compressedSize = directory.readUInt32LE(at + 20);
    const nameLength = directory.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
    if (directory.toString('utf8', at + 46, at + 46 + nameLength) === name) {
      const localOffset = directory.readUInt32LE(at + 42);
      const local = read(fd, localOffset, 30);
      const dataStart = localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      // Deflated data this long holds far more than `length` bytes of output.
      const data = read(fd, dataStart, Math.min(compressedSize, 16 * 1024));
      if (method === 0) {
        return data;
      }
      return method === 8 ? inflateRawSync(data, { finishFlush: zlibConstants.Z_SYNC_FLUSH }) : undefined;
    }
    at = next;
  }
  return undefined;
}

function read(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const bytes = readSync(fd, buffer, 0, length, position);
  return buffer.subarray(0, bytes);
}

/** Describes the SDK a `flutter` binary belongs to, when it is a real SDK checkout. */
export function flutterSdk(flutterPath: string): FlutterSdk | undefined {
  let root: string;
  try {
    // <sdk>/bin/flutter, after following the symlink a package manager adds.
    root = dirname(dirname(realpathSync(flutterPath)));
  } catch {
    return undefined;
  }
  const readText = (path: string): string | undefined => {
    try {
      return readFileSync(join(root, path), 'utf8').trim() || undefined;
    } catch {
      return undefined;
    }
  };
  let version: string | undefined;
  try {
    version = (JSON.parse(readText('bin/cache/flutter.version.json') ?? '{}') as { frameworkVersion?: string }).frameworkVersion;
  } catch {
    version = undefined;
  }
  return {
    root,
    dartSdk: readText('bin/cache/dart-sdk/revision')?.slice(0, 10),
    version: version ?? readText('version')
  };
}

/**
 * Picks the `flutter` to run. One the user chose is used as given. Otherwise
 * the candidates are the `flutter` on PATH, then FLUTTER_ROOT and common install
 * folders; the first one whose Dart SDK built the APK wins, and when the APK
 * doesn't say, or none of them built it, the first candidate does.
 */
export function resolveFlutterPath(explicit?: string, apkPath?: string): string {
  const chosen = explicit || process.env.ASTUR_FLUTTER_PATH;
  if (chosen) {
    // Used as given: quietly running another SDK would hide a typo, and the
    // spawn error names the path. A relative path is resolved here because
    // `flutter run` starts in the Flutter project, not in this folder.
    return /[\\/]/.test(chosen) ? resolve(chosen) : chosen;
  }
  const candidates = flutterCandidates();
  const builtWith = apkPath ? apkDartSdk(apkPath) : undefined;
  const builder = builtWith ? candidates.find((candidate) => flutterSdk(candidate)?.dartSdk === builtWith) : undefined;
  // Last resort: spawn reports a clear error if it isn't there.
  return builder ?? candidates[0] ?? 'flutter';
}

/**
 * The `flutter` binaries installed here, PATH first, each SDK once. The install
 * folders cover shells whose PATH is minimal, such as some IDE-launched scripts.
 */
export function flutterCandidates(): string[] {
  const home = homedir();
  const paths = [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, 'flutter')),
    process.env.FLUTTER_ROOT ? join(process.env.FLUTTER_ROOT, 'bin', 'flutter') : '',
    join(home, 'development', 'flutter', 'bin', 'flutter'),
    join(home, 'flutter', 'bin', 'flutter'),
    join(home, 'fvm', 'default', 'bin', 'flutter'),
    '/opt/homebrew/bin/flutter',
    '/usr/local/bin/flutter'
  ];
  const seen = new Set<string>();
  return paths.filter((path) => {
    if (!path || !isExecutableFile(path)) {
      return false;
    }
    const real = realpathSync(path);
    if (seen.has(real)) {
      return false;
    }
    seen.add(real);
    return true;
  });
}

/**
 * Explains why `flutterPath` can't drive the APK, or returns undefined when it
 * can or there's no way to tell.
 */
export function flutterApkMismatch(flutterPath: string, apkPath: string): string | undefined {
  const builtWith = apkDartSdk(apkPath);
  const sdk = flutterSdk(flutterPath);
  if (!builtWith || !sdk?.dartSdk || sdk.dartSdk === builtWith) {
    return undefined;
  }
  const builder = flutterCandidates()
    .map((path) => ({ path, sdk: flutterSdk(path) }))
    .find((candidate) => candidate.sdk?.dartSdk === builtWith);
  return (
    `Astur would run ${describe(flutterPath, sdk)}, but the APK was built with a different Flutter (Dart SDK ${builtWith}), ` +
    'and a debug APK can only be driven by the Flutter that built it. ' +
    (builder
      ? `${describe(builder.path, builder.sdk, 'at')} built it: set ASTUR_FLUTTER_PATH to it, or rebuild the APK.`
      : 'Rebuild the APK with this Flutter, or install the one that built it and set ASTUR_FLUTTER_PATH to it.')
  );
}

function describe(path: string, sdk: FlutterSdk | undefined, joiner?: 'at'): string {
  const name = sdk?.version ? `Flutter ${sdk.version}` : 'Flutter';
  return joiner ? `${name} at ${path}` : `${name} (${path})`;
}

/**
 * Why the project's packages need `flutter pub get` from this SDK before
 * `flutter run`, or undefined if they don't. Pub records the SDK that resolved a
 * project in `.dart_tool/package_config.json`, found here or, in a pub
 * workspace, in a parent folder.
 */
export function packagesNeedResolving(projectPath: string, flutterPath: string): string | undefined {
  let config: string | undefined;
  for (let dir = resolve(projectPath); ; dir = dirname(dir)) {
    const candidate = join(dir, '.dart_tool', 'package_config.json');
    if (isFile(candidate)) {
      config = candidate;
      break;
    }
    if (dirname(dir) === dir) {
      break;
    }
  }
  if (!config) {
    return 'the project has no .dart_tool/package_config.json yet';
  }
  let resolvedWith: string;
  try {
    const { flutterRoot } = JSON.parse(readFileSync(config, 'utf8')) as { flutterRoot?: unknown };
    if (typeof flutterRoot !== 'string') {
      return undefined;
    }
    resolvedWith = fileURLToPath(flutterRoot);
  } catch {
    return undefined;
  }
  const sdk = flutterSdk(flutterPath);
  if (!sdk || realpathOr(resolvedWith) === sdk.root) {
    return undefined;
  }
  return `its packages were resolved by the Flutter SDK at ${resolvedWith}`;
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
