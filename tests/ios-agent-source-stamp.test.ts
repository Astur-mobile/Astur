import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __testing, iosAgentSourceStamp } from '@astur-mobile/ios';

// npm resets every file in a package to the same timestamp, so an upgrade that
// changes the agent sources must still land in a new DerivedData directory.
const NPM_EPOCH = new Date('1985-10-26T08:15:00Z');
const SOURCES = [
  'AsturAgent.swift',
  'AsturAgentBridgeClient.swift',
  'AsturAgentServer.swift',
  'AsturAgentUITests.swift',
  'AsturGeometry.swift',
  'AsturIOSAgent.xcodeproj/project.pbxproj'
];

describe('iOS agent source stamp', () => {
  let dir: string;
  let project: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'astur-stamp-'));
    project = join(dir, 'AsturIOSAgent.xcodeproj');
    await mkdir(project);
    for (const source of SOURCES) {
      await write(source, `// ${source}\n`);
    }
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function write(source: string, content: string): Promise<void> {
    const path = join(dir, source);
    await writeFile(path, content);
    await utimes(path, NPM_EPOCH, NPM_EPOCH);
  }

  it('changes when a source changes even though npm left the timestamps alone', async () => {
    const before = iosAgentSourceStamp(project);

    await write('AsturAgent.swift', '// AsturAgent.swift, fixed\n');

    expect(iosAgentSourceStamp(project)).not.toBe(before);
  });

  it.each(SOURCES)('covers %s', async (source) => {
    const before = iosAgentSourceStamp(project);

    await write(source, '// changed\n');

    expect(iosAgentSourceStamp(project)).not.toBe(before);
  });

  it('is what the agent reports as its build', () => {
    const settings = __testing.bundledAgentBuildSettings({
      projectPath: project,
      bundleId: 'com.example.app',
      bridgeUrl: 'http://127.0.0.1:9000/',
      bridgeToken: 'token'
    });

    expect(settings.ASTUR_AGENT_BUILD).toBe(iosAgentSourceStamp(project).slice(0, 12));
    expect(settings.ASTUR_AUT_BUNDLE_ID).toBe('com.example.app');
  });

  it('stays the same for the same sources, whatever their timestamps', async () => {
    const before = iosAgentSourceStamp(project);
    await utimes(join(dir, 'AsturAgent.swift'), new Date(), new Date());

    expect(iosAgentSourceStamp(project)).toBe(before);
  });
});
