import { spawn } from 'node:child_process';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerInfo } from '@playwright/test';
import { afterEach, describe, expect, it } from 'vitest';
import type { AsturConfig, DeviceInfo } from '@astur-mobile/core';
import { acquireDeviceReservation, pathSafeName, type DeviceDirectory } from '../packages/test/src/reservation.js';

// Serials no real device uses, so these locks never meet a live run's.
const SERIAL = `emulator-test-${process.pid}`;
const OTHER_SERIAL = `emulator-test-${process.pid}-b`;

function worker(workerIndex: number): WorkerInfo {
  return { workerIndex, project: { name: 'reservation-test' } } as unknown as WorkerInfo;
}

function directory(resolved: DeviceInfo | undefined): DeviceDirectory {
  return {
    listDevices: async () => (resolved ? [resolved] : []),
    findDevice: async () => resolved
  };
}

const emulator: DeviceInfo = { id: SERIAL, name: 'Pixel', platform: 'android', kind: 'emulator', state: 'online' };

describe('device reservation', () => {
  const releases: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(releases.splice(0).map((release) => release()));
  });

  it('treats an id and an AVD that name the same emulator as one device', async () => {
    const byId: AsturConfig = { platform: 'android', device: { id: SERIAL } };
    const byAvd: AsturConfig = { platform: 'android', device: { avd: 'Pixel_Test' } };

    const first = await acquireDeviceReservation(byId, directory(emulator), worker(0));
    releases.push(first.release);

    await expect(acquireDeviceReservation(byAvd, directory(emulator), worker(1)))
      .rejects.toThrow(/could not reserve/);
  });

  it('pins the reserved device so the session opens that same device', async () => {
    const byAvd: AsturConfig = { platform: 'android', device: { avd: 'Pixel_Test' } };

    const reservation = await acquireDeviceReservation(byAvd, directory(emulator), worker(0));
    releases.push(reservation.release);

    expect(reservation.config.device).toEqual({ avd: 'Pixel_Test', id: SERIAL });
  });

  it('locks a device that was booted for the session once its serial is known', async () => {
    const byAvd: AsturConfig = { platform: 'android', device: { avd: 'Pixel_Test_Offline' } };
    const holder = await acquireDeviceReservation(
      { platform: 'android', device: { id: OTHER_SERIAL } },
      directory(undefined),
      worker(1)
    );
    releases.push(holder.release);

    const reservation = await acquireDeviceReservation(byAvd, directory(undefined), worker(0));
    releases.push(reservation.release);

    await expect(reservation.claimDevice(OTHER_SERIAL)).rejects.toThrow(/already reserved/);
  });

  describe('a lock left behind by an earlier run', () => {
    const STALE_SERIAL = `emulator-test-${process.pid}-stale`;
    const staleConfig: AsturConfig = { platform: 'android', device: { id: STALE_SERIAL } };
    const staleDevice: DeviceInfo = { ...emulator, id: STALE_SERIAL };
    const lockDir = join(tmpdir(), 'astur-device-locks', pathSafeName(`android:id=${STALE_SERIAL}`));

    afterEach(async () => {
      await rm(lockDir, { recursive: true, force: true });
      await rm(`${lockDir}.reclaim`, { recursive: true, force: true });
    });

    async function deadPid(): Promise<number> {
      const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      await new Promise((resolve) => child.once('exit', resolve));
      return child.pid!;
    }

    async function leaveLock(owner?: { pid: number }, ageMs = 0): Promise<void> {
      await mkdir(lockDir, { recursive: true });
      if (owner) {
        await writeFile(join(lockDir, 'owner.json'), JSON.stringify(owner));
      }
      const at = new Date(Date.now() - ageMs);
      await utimes(lockDir, at, at);
    }

    it('is reclaimed by exactly one of the workers that find it at the same time', async () => {
      const pid = await deadPid();
      for (let round = 0; round < 20; round += 1) {
        await leaveLock({ pid });

        const results = await Promise.allSettled(
          [0, 1, 2].map((index) => acquireDeviceReservation(staleConfig, directory(staleDevice), worker(index)))
        );
        const winners = results.filter((result) => result.status === 'fulfilled');
        const losers = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');

        expect(winners, `round ${round}`).toHaveLength(1);
        for (const loser of losers) {
          expect(String(loser.reason)).toMatch(/could not reserve/);
        }
        await (winners[0] as PromiseFulfilledResult<{ release(): Promise<void> }>).value.release();
      }
    });

    it('is not taken while its owner is still running, even one this user cannot signal', async () => {
      // pid 1 is always running and belongs to root, so signalling it fails
      // with EPERM rather than reporting a dead process.
      await leaveLock({ pid: 1 });

      await expect(acquireDeviceReservation(staleConfig, directory(staleDevice), worker(0)))
        .rejects.toThrow(/could not reserve/);
    });

    it('is reclaimed when its owner crashed before saying who it was', async () => {
      await leaveLock(undefined, 60_000);

      const reservation = await acquireDeviceReservation(staleConfig, directory(staleDevice), worker(0));
      releases.push(reservation.release);
    });

    it('is left alone while a worker may still be writing its owner file', async () => {
      await leaveLock();

      await expect(acquireDeviceReservation(staleConfig, directory(staleDevice), worker(0)))
        .rejects.toThrow(/could not reserve/);
    });
  });
});
