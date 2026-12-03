// Fingerprint of everything that goes into the bundled Android agent APKs.
//
// The APKs under packages/android/assets/agent are built by hand and committed,
// and an APK is not byte-for-byte reproducible (its zip wrapper changes between
// builds even when the code inside does not), so its own hash cannot show
// whether it is current. The fingerprint of its sources can: the build script
// records it next to the APKs, and a unit test fails when the sources no longer
// match what was built.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SOURCE_ROOTS = [
  'agents/android-uiautomator',
  'packages/android-agent/src',
  'packages/android-agent/build.gradle.kts',
  'packages/android-agent/settings.gradle.kts',
  'packages/android-agent/gradle.properties',
  'packages/android-agent/gradle/wrapper/gradle-wrapper.properties'
];

/** Files under agents/android-uiautomator that are documentation, not code. */
const IGNORED = new Set(['agents/android-uiautomator/README.md']);

export const ANDROID_AGENT_STAMP_PATH = 'packages/android/assets/agent/agent-source.sha256';

export function androidAgentSourceFiles(repoRoot) {
  const files = [];
  for (const root of SOURCE_ROOTS) {
    collect(repoRoot, join(repoRoot, root), files);
  }
  return files.filter((file) => !IGNORED.has(file)).sort();
}

export function androidAgentSourceStamp(repoRoot) {
  const digest = createHash('sha256');
  for (const file of androidAgentSourceFiles(repoRoot)) {
    // Line endings are normalised so a Windows checkout gets the same stamp.
    const text = readFileSync(join(repoRoot, file), 'utf8').replace(/\r\n/g, '\n');
    digest.update(`${file}\0${createHash('sha256').update(text).digest('hex')}\n`);
  }
  return digest.digest('hex');
}

function collect(repoRoot, path, out) {
  if (!existsSync(path)) {
    return;
  }

  if (statSync(path).isDirectory()) {
    for (const name of readdirSync(path)) {
      collect(repoRoot, join(path, name), out);
    }
    return;
  }

  out.push(relative(repoRoot, path).split(sep).join('/'));
}
