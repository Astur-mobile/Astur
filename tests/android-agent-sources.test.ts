import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ANDROID_AGENT_STAMP_PATH,
  androidAgentSourceFiles,
  androidAgentSourceStamp
} from '../scripts/android-agent-stamp.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

describe('bundled Android agent', () => {
  it('fingerprints the Kotlin agent and its build files', () => {
    const files = androidAgentSourceFiles(repoRoot);
    expect(files).toContain('agents/android-uiautomator/AsturAgent.kt');
    expect(files).toContain('packages/android-agent/src/androidTest/kotlin/dev/astur/agent/AsturAgentServer.kt');
    expect(files).toContain('packages/android-agent/build.gradle.kts');
  });

  it('was built from the current agent sources', () => {
    const stampPath = join(repoRoot, ANDROID_AGENT_STAMP_PATH);
    expect(existsSync(stampPath), `${ANDROID_AGENT_STAMP_PATH} is missing`).toBe(true);
    expect(
      readFileSync(stampPath, 'utf8').trim(),
      'The Android agent sources changed but the bundled APKs were not rebuilt. Run `npm run build:android-agent`.'
    ).toBe(androidAgentSourceStamp(repoRoot));
  });
});

describe('bundled Android agent build', () => {
  it('reports the sources it was built from', () => {
    const stamp = readFileSync(join(repoRoot, ANDROID_AGENT_STAMP_PATH), 'utf8').trim();
    const manifest = readZipEntry(
      join(repoRoot, 'packages/android/assets/agent/astur-android-agent-debug.apk'),
      'AndroidManifest.xml'
    );
    const build = stamp.slice(0, 12);
    // Binary XML keeps its strings as UTF-8 or UTF-16 depending on the build tools.
    const found = manifest.includes(Buffer.from(build, 'utf8')) || manifest.includes(Buffer.from(build, 'utf16le'));
    expect(found, `the agent APK's versionName is not ${build}. Run \`npm run build:android-agent\`.`).toBe(true);
  });
});

function readZipEntry(path: string, name: string): Buffer {
  const zip = readFileSync(path);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let offset = zip.readUInt32LE(end + 16);
  const entries = zip.readUInt16LE(end + 10);
  for (let index = 0; index < entries; index += 1) {
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localHeader = zip.readUInt32LE(offset + 42);
    if (zip.toString('utf8', offset + 46, offset + 46 + nameLength) === name) {
      const dataStart = localHeader + 30 + zip.readUInt16LE(localHeader + 26) + zip.readUInt16LE(localHeader + 28);
      const data = zip.subarray(dataStart, dataStart + compressedSize);
      return method === 0 ? data : inflateRawSync(data);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`${name} not found in ${path}`);
}
