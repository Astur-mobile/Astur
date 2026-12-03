import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { NativeAgentInfo } from '@astur-mobile/core';
import { IosAgentBridge } from '../packages/ios/src/agentBridge.js';

const INFO: NativeAgentInfo = {
  id: 'astur-ios-xctest',
  platform: 'ios',
  version: '0.1.0',
  protocolVersion: 1,
  capabilities: ['agent.ping', 'tree.get']
};

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === 'object' && address ? address.port : 0;
}

function call(bridge: IosAgentBridge, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${bridge.endpoint}${path}`, init);
}

function registration(): string {
  return JSON.stringify({ id: 'register', ok: true, result: INFO, data: INFO });
}

describe('iOS agent bridge', () => {
  const bridges: IosAgentBridge[] = [];

  afterEach(async () => {
    await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  });

  async function start(): Promise<IosAgentBridge> {
    const bridge = await IosAgentBridge.start(await freePort(), 2_000);
    bridges.push(bridge);
    return bridge;
  }

  it('hands each session its own token to pass to the agent', async () => {
    const first = await start();
    const second = await start();

    expect(first.token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(first.token).not.toBe(second.token);
  });

  it('accepts the agent that presents the token', async () => {
    const bridge = await start();

    const response = await call(bridge, '/register', {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` },
      body: registration()
    });

    expect(response.status).toBe(200);
    await expect(bridge.waitForRegistration(500)).resolves.toMatchObject({ platform: 'ios' });
  });

  it('refuses to register an agent without the token', async () => {
    const bridge = await start();

    const response = await call(bridge, '/register', { method: 'POST', body: registration() });

    expect(response.status).toBe(401);
    await expect(bridge.waitForRegistration(200)).rejects.toBeDefined();
  });

  it('does not hand commands to a poller without the token', async () => {
    const bridge = await start();
    await call(bridge, '/register', {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` },
      body: registration()
    });
    const client = bridge.createClient(INFO);
    const command = client.command('tree.get');
    command.catch(() => undefined);

    const stolen = await call(bridge, '/command');

    expect(stolen.status).toBe(401);
  });

  it('refuses a forged result without the token', async () => {
    const bridge = await start();
    const response = await call(bridge, '/response', {
      method: 'POST',
      body: JSON.stringify({ id: 'anything', ok: true, result: {} })
    });

    expect(response.status).toBe(401);
  });

  describe('when the agent stops taking commands', () => {
    const authorized = (bridge: IosAgentBridge) => ({ authorization: `Bearer ${bridge.token}` });

    async function startQuick(commandTimeout: number): Promise<IosAgentBridge> {
      const bridge = await IosAgentBridge.start(await freePort(), commandTimeout);
      bridges.push(bridge);
      return bridge;
    }

    it('fails a command no agent ever picks up, instead of waiting forever', async () => {
      const bridge = await startQuick(300);
      const client = bridge.createClient(INFO);

      const startedAt = Date.now();
      await expect(client.command('tree.get')).rejects.toMatchObject({ code: 'IOS_XCTEST_AGENT_UNRESPONSIVE', retryable: false });
      expect(Date.now() - startedAt).toBeLessThan(1_500);
    });

    it('lets a command wait behind a slow one the agent is still running', async () => {
      const bridge = await startQuick(400);
      const client = bridge.createClient(INFO);

      const slow = client.command('tree.get');
      const poll = await call(bridge, '/command', { headers: authorized(bridge) });
      const delivered = await poll.json() as { id: string };
      const queued = client.command('agent.ping');

      // The first command finishes just inside its own timeout. The second
      // waited behind it for longer than one timeout, which is not the agent
      // being gone.
      await new Promise((resolve) => setTimeout(resolve, 350));
      await call(bridge, '/response', {
        method: 'POST',
        headers: authorized(bridge),
        body: JSON.stringify({ id: delivered.id, ok: true, result: { type: 'application' } })
      });
      await expect(slow).resolves.toMatchObject({ type: 'application' });

      await new Promise((resolve) => setTimeout(resolve, 150));
      const next = await call(bridge, '/command', { headers: authorized(bridge) });
      const second = await next.json() as { id: string; method: string };
      expect(second.method).toBe('agent.ping');
      await call(bridge, '/response', {
        method: 'POST',
        headers: authorized(bridge),
        body: JSON.stringify({ id: second.id, ok: true, result: INFO })
      });
      await expect(queued).resolves.toMatchObject({ platform: 'ios' });
    });

    it('fails waiting and later commands at once when the agent process exits', async () => {
      const bridge = await startQuick(10_000);
      const client = bridge.createClient(INFO);

      const pending = client.command('tree.get');
      bridge.agentExited('the XCUITest runner crashed (exit code 65)');

      const startedAt = Date.now();
      await expect(pending).rejects.toMatchObject({ code: 'IOS_XCTEST_AGENT_EXITED', retryable: false });
      await expect(client.command('agent.ping')).rejects.toMatchObject({ code: 'IOS_XCTEST_AGENT_EXITED', retryable: false });
      expect(Date.now() - startedAt).toBeLessThan(500);
    });
  });
});
