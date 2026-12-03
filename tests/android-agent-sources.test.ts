import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
