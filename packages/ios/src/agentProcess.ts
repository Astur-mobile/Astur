// The xcodebuild process that runs the agent: tracking it, waiting for it, and
// stopping it, including when the test process itself goes away.
import { execFile, type ChildProcess } from 'node:child_process';
import type { NormalizedCapabilities } from '@astur-mobile/protocol';
import {
  AsturError,
  connectNativeAgentClient,
  delay,
  type NativeAgentClient
} from '@astur-mobile/core';
import { IosAgentBridge } from './agentBridge.js';

export interface IosNativeAgentRuntime {
  client: NativeAgentClient;
  endpoint: string;
  bridge?: IosAgentBridge;
  hostPort?: number;
  process?: ChildProcess;
}

// Every bundled XCUITest agent is spawned `detached` so it leads its own
// process group; that lets us tear down xcodebuild *and* the test runner it
// spawns with a single group signal instead of leaking a session that keeps
// the simulator/device busy. The WeakSet drives group-vs-direct signalling in
// signalChildProcess; activeIosAgentPids backs the synchronous exit handler.
const detachedIosAgentProcesses = new WeakSet<ChildProcess>();

const activeIosAgentPids = new Set<number>();

let iosAgentExitHandlerInstalled = false;

export function trackIosAgentProcess(child: ChildProcess): void {
  detachedIosAgentProcesses.add(child);
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }

  activeIosAgentPids.add(pid);
  child.once('exit', () => activeIosAgentPids.delete(pid));
  installIosAgentExitHandler();
}

// Last-resort cleanup: if the Node process exits for any reason that still runs
// 'exit' (normal return, process.exit, uncaught exception), synchronously
// SIGKILL every tracked agent process group so no orphaned xcodebuild session
// keeps holding the simulator. Catchable termination signals are wired to flow
// through the same path so the graceful close() runs first when possible.
function killTrackedIosAgentGroups(): void {
  for (const pid of activeIosAgentPids) {
    try {
      // Negative pid targets the whole process group (xcodebuild plus the
      // XCUITest runner it spawns), since agents are launched detached in their
      // own group.
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process already gone.
      }
    }
  }
}

function installIosAgentExitHandler(): void {
  if (iosAgentExitHandlerInstalled) {
    return;
  }
  iosAgentExitHandlerInstalled = true;

  // Normal exit / process.exit / uncaught exception.
  process.once('exit', killTrackedIosAgentGroups);

  // Forcefully closing the terminal sends SIGHUP to the foreground process
  // group. Node does not fire 'exit' for it, and the detached agent group does
  // not receive it (it lives in its own group), so without this the xcodebuild
  // session is orphaned — holding the simulator and writing DerivedData — until
  // the next run reaps it. This process (the CLI for codegen, or the Playwright
  // worker for tests) is in the foreground group and does get SIGHUP, so kill
  // the tracked agent groups synchronously, then terminate with the
  // conventional SIGHUP exit code. The graceful close() still owns SIGINT /
  // SIGTERM and normal completion; this is only the last-resort net.
  process.once('SIGHUP', () => {
    killTrackedIosAgentGroups();
    process.exit(129);
  });
}

// Kill leftover XCUITest agent sessions for this project + device before
// starting a new one. Guards against accumulation when a previous run was
// SIGKILLed or crashed hard (cases where no in-process cleanup could run).
export async function reapStaleIosAgentSessions(projectPath: string, deviceId: string): Promise<void> {
  // Escape hatch for setups that intentionally manage their own agent lifecycle
  // (e.g. an externally launched, shared XCUITest session).
  if (process.env.ASTUR_IOS_AGENT_REAP === '0') {
    return;
  }

  // Match xcodebuild test sessions for this exact project + device. Regex
  // metacharacters in the path (notably '.') stay permissive, which only widens
  // the match slightly while remaining specific to this device id.
  const pattern = `xcodebuild.*${projectPath}.*id=${deviceId}`;
  let stdout: string;
  try {
    ({ stdout } = await new Promise<{ stdout: string }>((resolve) => {
      execFile(
        'pgrep',
        ['-f', pattern],
        { encoding: 'utf8' },
        (_error, out) => resolve({ stdout: out ?? '' })
      );
    }));
  } catch {
    return;
  }

  const ownPid = process.pid;
  for (const line of stdout.split('\n')) {
    const pid = Number.parseInt(line.trim(), 10);
    if (!Number.isInteger(pid) || pid <= 0 || pid === ownPid || activeIosAgentPids.has(pid)) {
      continue;
    }

    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      continue;
    }

    await delay(500);
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Exited after SIGTERM.
    }
  }
}

export function waitForProcessExit(child: ChildProcess, timeout: number): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, timeout);

    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function createBoundedOutputCapture(limit = 20_000): {
  attach(process: ChildProcess): void;
  text(): string;
} {
  let output = '';
  const append = (chunk: Buffer | string): void => {
    output += chunk.toString();
    if (output.length > limit) {
      output = output.slice(output.length - limit);
    }
  };

  return {
    attach(process) {
      process.stdout?.on('data', append);
      process.stderr?.on('data', append);
    },
    text() {
      return output.trim();
    }
  };
}

export function waitForChildExit(
  child: ChildProcess | undefined,
  timeoutMs?: number,
  abortSignal?: AbortSignal
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (!child) {
    return Promise.resolve({ code: null, signal: null });
  }

  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
      }
      child.off('exit', onExit);
      child.off('error', onError);
      abortSignal?.removeEventListener('abort', onAbort);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      resolve({ code, signal });
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    // Lets the loser of a Promise.race detach its exit/error listeners instead
    // of leaking them on a child that lives for the whole session.
    const onAbort = (): void => {
      cleanup();
      resolve({ code: null, signal: null });
    };

    if (abortSignal?.aborted) {
      resolve({ code: null, signal: null });
      return;
    }

    child.once('exit', onExit);
    child.once('error', onError);
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        cleanup();
        resolve({ code: null, signal: null });
      }, timeoutMs);
    }
  });
}

export async function terminateChildProcess(
  child: ChildProcess | undefined,
  options: { graceMs?: number } = {}
): Promise<void> {
  if (!child) {
    return;
  }

  signalChildProcess(child, 'SIGINT');
  const gracefulExit = await waitForChildExit(child, options.graceMs ?? 2_000).catch(() => ({ code: null, signal: null }));
  if (gracefulExit.code !== null || gracefulExit.signal !== null) {
    return;
  }

  signalChildProcess(child, 'SIGKILL');
  await waitForChildExit(child, 1_000).catch(() => undefined);
}

function signalChildProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (detachedIosAgentProcesses.has(child) && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to direct child signaling.
    }
  }

  child.kill(signal);
}

export function formatExitStatus(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal) {
    return `signal ${signal}`;
  }

  if (code !== null) {
    return `exit code ${code}`;
  }

  return 'unknown exit status';
}

async function waitForIosAgent(
  endpoint: string,
  capabilities: NormalizedCapabilities
): Promise<NativeAgentClient> {
  const deadline = Date.now() + capabilities.agent.launchTimeout;
  let lastError: unknown;

  while (Date.now() <= deadline) {
    try {
      const remaining = Math.max(100, deadline - Date.now());
      return await connectNativeAgentClient({
        endpoint,
        platform: 'ios',
        handshakeTimeout: Math.min(1_000, remaining),
        commandTimeout: capabilities.agent.commandTimeout
      });
    } catch (error) {
      lastError = error;
      await delay(250);
    }
  }

  throw new AsturError(
    'IOS_XCTEST_AGENT_CONNECT_FAILED',
    `Timed out waiting for iOS XCUITest agent at ${endpoint}.`,
    {
      endpoint,
      timeout: capabilities.agent.launchTimeout,
      cause: lastError
    }
  );
}
