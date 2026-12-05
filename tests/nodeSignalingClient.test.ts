import { describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io-client';
import type { AppConfig } from '../src/config/schema.js';
import type { NodeIdentity } from '../src/identity/nodeIdentity.js';
import type { LocalApiDeps } from '../src/localApi/dispatch.js';
import type { Logger } from '../src/logging/logger.js';
import { NodeSignalingClient } from '../src/webrtc/nodeSignalingClient.js';

type Listener = (...args: unknown[]) => void;

class TestSocket {
  connected = true;
  readonly emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
  private readonly listeners = new Map<string, Listener[]>();

  on(event: string, listener: Listener): this {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  timeout(milliseconds: number): this {
    expect(milliseconds).toBe(15_000);
    return this;
  }

  emit(
    event: string,
    payload: Record<string, unknown>,
    acknowledge?: (error: Error | null, response?: Record<string, unknown>) => void,
  ): this {
    this.emitted.push({ event, payload });
    acknowledge?.(null, { ok: true });
    return this;
  }

  disconnect(): this {
    this.connected = false;
    return this;
  }

  trigger(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
}

describe('node Socket.IO signaling client', () => {
  it('sends the node announcement after Socket.IO reports the transport connected', async () => {
    const socket = new TestSocket();
    const socketFactory = vi.fn((_url: string, _options: Record<string, unknown>) => socket as unknown as Socket);
    const logger = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;
    const client = new NodeSignalingClient({
      config: { apiBaseUrl: 'https://api.example.test', operatorToken: 'test-token' } as AppConfig,
      nodeId: 'node-test-1',
      localApi: {} as LocalApiDeps,
      identity: { fingerprint: 'fingerprint-test' } as NodeIdentity,
      logger,
      socketFactory,
    });

    client.start();

    expect(socketFactory).toHaveBeenCalledOnce();
    const [url, options] = socketFactory.mock.calls[0]!;
    expect(url).toBe('https://api.example.test/node-signaling');
    expect(options).toMatchObject({
      transports: ['websocket'],
      auth: { token: 'test-token', nodeId: 'node-test-1' },
      reconnection: true,
    });

    socket.trigger('connect');
    await vi.waitFor(() => expect(socket.emitted.map(({ event }) => event)).toContain('node:announce'));
    expect(socket.emitted.find(({ event }) => event === 'node:announce')?.payload).toMatchObject({
      protocolVersion: 1,
      fingerprint: 'fingerprint-test',
      capabilities: { relay: true, directConnect: true, resumable: false },
    });

    await client.stop();
    expect(socket.connected).toBe(false);
  });
});
