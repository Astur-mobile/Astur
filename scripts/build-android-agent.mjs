#!/usr/bin/env node
// Builds the Android agent and refreshes the APKs bundled in @astur-mobile/android.
//
//   npm run build:android-agent
//
// Needs JDK 17 and the Android SDK (ANDROID_HOME). Gradle comes from the wrapper.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANDROID_AGENT_STAMP_PATH, androidAgentSourceStamp } from './android-agent-stamp.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const projectDir = join(repoRoot, 'packages', 'android-agent');
const gradlew = join(projectDir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');

const stamp = androidAgentSourceStamp(repoRoot);

// Clean first: an incremental build can leave stale dex files in the APK.
// The agent reports the start of the stamp as its build (the APK's versionName).
const build = spawnSync(gradlew, [
  'clean',
  'assembleDebug',
  'assembleAndroidTest',
  `-PasturAgentBuild=${stamp.slice(0, 12)}`,
  '--console=plain'
], {
  cwd: projectDir,
  stdio: 'inherit',
  shell: process.platform === 'win32'
});
if (build.status !== 0) {
  process.exit(build.status ?? 1);
}

const assetsDir = join(repoRoot, 'packages', 'android', 'assets', 'agent');
mkdirSync(assetsDir, { recursive: true });
const outputs = join(projectDir, 'build', 'outputs', 'apk');
copyFileSync(join(outputs, 'debug', 'astur-android-agent-debug.apk'), join(assetsDir, 'astur-android-agent-debug.apk'));
copyFileSync(
  join(outputs, 'androidTest', 'debug', 'astur-android-agent-debug-androidTest.apk'),
  join(assetsDir, 'astur-android-agent-debug-androidTest.apk')
);

writeFileSync(join(repoRoot, ANDROID_AGENT_STAMP_PATH), `${stamp}\n`);
console.log(`Bundled agent APKs updated (sources ${stamp.slice(0, 12)}).`);
