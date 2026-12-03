// Reading adb and shell output, and quoting what goes into `adb shell`.
import type {
  Bounds,
  DeviceFileEntry,
  DeviceInfo,
  DeviceOrientation,
  ForegroundApp,
  InstalledApp,
  KeyboardState
} from '@astur-mobile/protocol';
import { AsturError } from '@astur-mobile/core';

export interface AndroidApkMetadata {
  packageName: string;
  launchActivity?: string;
  versionName?: string;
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

export function androidOrientationForRotation(rotation: number): DeviceOrientation {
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

export function androidRotationForOrientation(orientation: DeviceOrientation): number {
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

export function escapeAndroidInputText(value: string): string {
  return value.replaceAll('%', '%25').replace(/\s/g, '%s');
}

export function firstLine(value: string): string {
  return value.split(/\r?\n/).find(Boolean) ?? value.trim();
}
