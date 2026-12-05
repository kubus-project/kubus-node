import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

interface Message {
  data: Buffer;
  isBinary: boolean;
}

async function withTimeout<T>(promise: Promise<T>, description: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out while ${description}`)), 10_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

it(
  "uses engine.io-client's overridden ws package for real loopback text and binary frames",
  async () => {
    const testRequire = createRequire(import.meta.url);
    const socketIoClientEntry = testRequire.resolve('socket.io-client');
    const socketIoClientRequire = createRequire(socketIoClientEntry);
    const engineIoClientEntry = socketIoClientRequire.resolve('engine.io-client');
    const engineIoClientRequire = createRequire(engineIoClientEntry);
    const wsEntry = engineIoClientRequire.resolve('ws');
    const wsRequire = createRequire(wsEntry);
    const wsPackagePath = wsRequire.resolve('./package.json');

    // Resolve from engine.io-client because ws is transitive here; this is the
    // same Node resolution base its own CommonJS entry uses.
    const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
      overrides?: { 'engine.io-client'?: { ws?: string } };
    };
    const expectedVersion = packageJson.overrides?.['engine.io-client']?.ws;
    expect(expectedVersion).toBe('8.23.0');

    const installedWs = JSON.parse(await readFile(wsPackagePath, 'utf8')) as { version?: string };
    expect(installedWs.version).toBe(expectedVersion);

    // A real Socket.IO handshake would need this test to emulate both
    // Engine.IO and Socket.IO packets. Keep the scope on the overridden ws
    // transport itself and prove both directions with its real client/server.
    const ws = engineIoClientRequire(wsEntry) as {
      WebSocket: { CLOSED: number } & (new (url: string) => any);
      WebSocketServer: new (options: { host: string; port: number }) => any;
    };
    const server = new ws.WebSocketServer({ host: '127.0.0.1', port: 0 });
    let client: any;
    const serverMessages: Message[] = [];
    const clientMessages: Message[] = [];
    let resolveServerExchange: (() => void) | undefined;
    let rejectServerExchange: ((error: Error) => void) | undefined;
    let resolveClientExchange: (() => void) | undefined;
    let rejectClientExchange: ((error: Error) => void) | undefined;
    const serverExchange = new Promise<void>((resolve, reject) => {
      resolveServerExchange = resolve;
      rejectServerExchange = reject;
    });
    const clientExchange = new Promise<void>((resolve, reject) => {
      resolveClientExchange = resolve;
      rejectClientExchange = reject;
    });
    const listening = new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    server.on('error', (error: Error) => {
      rejectServerExchange?.(error);
      rejectClientExchange?.(error);
    });

    server.on('connection', (serverSocket: any) => {
      serverSocket.on('message', (data: Buffer, isBinary: boolean) => {
        serverMessages.push({ data: Buffer.from(data), isBinary });
        if (serverMessages.length === 2) {
          serverSocket.send('server text');
          serverSocket.send(Buffer.from([0x00, 0xff, 0x42]), { binary: true });
          resolveServerExchange?.();
        }
      });
      serverSocket.on('error', (error: Error) => rejectServerExchange?.(error));
    });

    try {
      await withTimeout(listening, 'waiting for the loopback WebSocket server');
      const address = server.address() as { port: number } | null;
      if (!address) throw new Error('Loopback WebSocket server has no bound address');

      client = new ws.WebSocket(`ws://127.0.0.1:${address.port}`);
      client.on('open', () => {
        client.send('client text');
        client.send(Buffer.from([0x00, 0xff, 0x24]), { binary: true });
      });
      client.on('message', (data: Buffer, isBinary: boolean) => {
        clientMessages.push({ data: Buffer.from(data), isBinary });
        if (clientMessages.length === 2) resolveClientExchange?.();
      });
      client.on('error', (error: Error) => {
        rejectServerExchange?.(error);
        rejectClientExchange?.(error);
      });

      await Promise.all([
        withTimeout(serverExchange, 'receiving client WebSocket frames'),
        withTimeout(clientExchange, 'receiving server WebSocket frames'),
      ]);

      const summarize = (messages: Message[]) =>
        messages.map(({ data, isBinary }) => ({
          isBinary,
          content: isBinary ? [...data] : data.toString('utf8'),
        }));
      expect(summarize(serverMessages)).toEqual([
        { isBinary: false, content: 'client text' },
        { isBinary: true, content: [0x00, 0xff, 0x24] },
      ]);
      expect(summarize(clientMessages)).toEqual([
        { isBinary: false, content: 'server text' },
        { isBinary: true, content: [0x00, 0xff, 0x42] },
      ]);
    } finally {
      if (client && client.readyState !== ws.WebSocket.CLOSED) client.terminate();
      for (const socket of server.clients as Set<any>) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  25_000,
);
