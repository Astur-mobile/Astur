import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The frame maths of the iOS agent has no XCTest dependency, so it is compiled
// and run here on its own. A trap in Int(_:) used to crash the XCUITest runner
// and leave the test hanging (#35).
const root = fileURLToPath(new URL('..', import.meta.url));
const hasSwift = process.platform === 'darwin'
  && spawnSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' }).status === 0;

describe('iOS agent geometry', () => {
  it.skipIf(!hasSwift)('turns any frame XCUITest reports into bounds without crashing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'astur-geometry-'));
    try {
      const binary = join(dir, 'geometry-check');
      execFileSync('xcrun', [
        'swiftc',
        '-o', binary,
        join(root, 'packages/ios/assets/ios-xctest-agent/AsturGeometry.swift'),
        join(root, 'tests/swift/geometry-check/main.swift')
      ], { stdio: 'pipe' });

      const result = spawnSync(binary, { encoding: 'utf8' });

      expect(result.signal, result.stderr).toBeNull();
      expect(result.stdout.trim()).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
