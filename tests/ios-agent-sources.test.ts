import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The iOS agent has two copies: agents/ is the project developers open in
// Xcode, and packages/ios/assets/ is what @astur-mobile/ios ships and builds on
// users' machines. They drifted once, unnoticed for months, so features that
// worked in development (keyboard.type, by.native) never reached users. Later
// the Xcode project drifted too: a real-device build step existed only in the
// development copy. So every file is compared, the project included. Signing
// stays out of both: set ASTUR_IOS_DEVELOPMENT_TEAM, or pick a team in Xcode
// without committing it.
const root = fileURLToPath(new URL('..', import.meta.url));
const development = join(root, 'agents/ios-xctest-agent');
const shipped = join(root, 'packages/ios/assets/ios-xctest-agent');

/** Files Xcode writes per user; git ignores them. */
const LOCAL_ONLY = new Set(['xcuserdata', '.DS_Store']);

function agentFiles(dir: string): string[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (LOCAL_ONLY.has(entry.name)) {
        continue;
      }
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else {
        files.push(relative(dir, path));
      }
    }
  };
  walk(dir);
  return files.sort();
}

describe('iOS agent sources', () => {
  it('ship the same files the development project builds', () => {
    expect(agentFiles(shipped)).toEqual(agentFiles(development));
  });

  it.each(agentFiles(development))('ship %s unchanged', (name) => {
    expect(readFileSync(join(shipped, name), 'utf8')).toBe(readFileSync(join(development, name), 'utf8'));
  });

  it('do not commit a signing team', () => {
    const project = readFileSync(join(development, 'AsturIOSAgent.xcodeproj/project.pbxproj'), 'utf8');
    expect(project).not.toMatch(/DEVELOPMENT_TEAM = \w+;/);
  });
});
