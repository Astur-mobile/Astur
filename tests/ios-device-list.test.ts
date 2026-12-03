import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createIosDriver, parseDevicectlDevices } from '@astur-mobile/ios';

const SIMULATOR = 'A09C2984-33C4-47CE-9D7E-7AF5272E95AD';
const PHONE = '00008030-000548220EF0802E';

function devicectlEntry(udid: string, name: string, reality?: string) {
  return {
    connectionProperties: { pairingState: 'paired' },
    deviceProperties: { bootState: 'booted', name, osVersionNumber: '27.2' },
    hardwareProperties: { marketingName: name, platform: 'iOS', udid, ...(reality ? { reality } : {}) }
  };
}

describe('iOS device list', () => {
  it('does not report a simulator devicectl marks as virtual as a real device', () => {
    const devices = parseDevicectlDevices({
      result: {
        devices: [
          devicectlEntry(SIMULATOR, 'iPhone 17', 'virtual'),
          devicectlEntry(PHONE, 'Amr iPhone', 'physical')
        ]
      }
    });

    expect(devices.map((device) => device.id)).toEqual([PHONE]);
  });

  describe('when devicectl also lists booted simulators (#36)', () => {
    let dir: string;
    let xcrun: string;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'astur-ios-devices-'));
      xcrun = join(dir, 'xcrun');
      // Lists the booted simulator through devicectl too, with no field that
      // says it is one, as Xcode 27 was reported to.
      const devicectl = { result: { devices: [devicectlEntry(SIMULATOR, 'iPhone 17'), devicectlEntry(PHONE, 'Amr iPhone')] } };
      const simctl = {
        devices: {
          'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
            { name: 'iPhone 17', udid: SIMULATOR, state: 'Booted', isAvailable: true }
          ]
        }
      };
      await writeFile(xcrun, `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'simctl') {
  process.stdout.write(${JSON.stringify(JSON.stringify(simctl))});
} else if (args[0] === 'devicectl') {
  writeFileSync(args[args.indexOf('--json-output') + 1], ${JSON.stringify(JSON.stringify(devicectl))});
} else {
  process.exit(1);
}
`);
      await chmod(xcrun, 0o755);
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('lists each simulator once, as a simulator', async () => {
      const devices = await createIosDriver({ xcrunPath: xcrun }).listDevices();

      expect(devices.map((device) => [device.id, device.kind])).toEqual([
        [PHONE, 'real'],
        [SIMULATOR, 'simulator']
      ]);
    });
  });
});
