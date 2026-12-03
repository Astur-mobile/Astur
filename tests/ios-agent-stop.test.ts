import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __testing } from '@astur-mobile/ios';

// Stands in for xcodebuild: on SIGINT it takes a few seconds to write its
// result bundle before it exits. Killed before that, the bundle is left
// half-written and xcresulttool cannot open it (#36).
const SLOW_TO_STOP = `
process.on('SIGINT', () => {
  setTimeout(() => {
    require('node:fs').writeFileSync(process.argv[1], 'done');
    process.exit(0);
  }, 3000);
});
process.stdout.write('ready');
setInterval(() => {}, 1000);
`;

describe('stopping the iOS agent process', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'astur-agent-stop-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function startSlowToStop(marker: string) {
    const child = spawn(process.execPath, ['-e', SLOW_TO_STOP, marker], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
    return child;
  }

  it('gives xcodebuild time to finish writing its results when asked to', async () => {
    const marker = join(dir, 'Info.plist');
    const child = await startSlowToStop(marker);

    await __testing.terminateChildProcess(child, { graceMs: 10_000 });

    expect(existsSync(marker)).toBe(true);
    expect(child.exitCode).toBe(0);
  }, 15_000);

  it('still kills a process that does not stop within the grace period', async () => {
    const marker = join(dir, 'Info.plist');
    const child = await startSlowToStop(marker);
    const startedAt = Date.now();

    await __testing.terminateChildProcess(child, { graceMs: 200 });

    expect(child.signalCode).toBe('SIGKILL');
    expect(existsSync(marker)).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });
});
