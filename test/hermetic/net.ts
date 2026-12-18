/**
 * In-memory Unix-domain sockets for tests. A path-bound server registers in a
 * map instead of binding a socket file on disk; `connect(path)` gets one end of
 * an in-memory duplex pair. The socket file still appears in the overlay
 * filesystem while the server listens, so existence checks behave as on disk.
 * Numeric-port (TCP) servers and connections go to the real `net` module.
 */
import { Duplex } from 'node:stream';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as NodeNet from 'node:net';

type ConnectionListener = (socket: MemSocket) => void;

const servers = new Map<string, MemServer>();

/** One end of an in-memory connection. */
export class MemSocket extends Duplex {
  peer: MemSocket | undefined;
  private timeoutMs = 0;
  private timer: NodeJS.Timeout | undefined;
  readonly remoteAddress = undefined;

  constructor() {
    super({ allowHalfOpen: false });
    this.on('data', () => this.touch());
  }

  override _read(): void {}

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.touch();
    const peer = this.peer;
    if (!peer || peer.destroyed) return cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    setImmediate(() => peer.push(chunk));
    cb();
  }

  override _final(cb: (err?: Error | null) => void): void {
    const peer = this.peer;
    if (peer && !peer.destroyed) setImmediate(() => peer.push(null));
    cb();
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    if (this.timer) clearTimeout(this.timer);
    const peer = this.peer;
    if (peer && !peer.destroyed) setImmediate(() => peer.push(null));
    cb(err);
  }

  /** Emit 'timeout' after `ms` of inactivity (0 disables), as net.Socket does. */
  setTimeout(ms: number, cb?: () => void): this {
    this.timeoutMs = ms;
    if (cb) this.once('timeout', cb);
    this.touch();
    return this;
  }

  private touch(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.timeoutMs > 0 && !this.destroyed) this.timer = setTimeout(() => this.emit('timeout'), this.timeoutMs);
  }

  setNoDelay(): this {
    return this;
  }

  setKeepAlive(): this {
    return this;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }
}

/** A path-bound server. */
export class MemServer extends EventEmitter {
  private socketPath: string | undefined;
  private readonly connections = new Set<MemSocket>();
  listening = false;

  constructor(private readonly onConnection?: ConnectionListener) {
    super();
    if (onConnection) this.on('connection', onConnection);
  }

  listen(target: string, cb?: () => void): this {
    // Like net: the bind happens inside listen(); 'listening' follows async.
    const p = path.resolve(target);
    const fail = (code: string, msg: string) =>
      setImmediate(() => this.emit('error', Object.assign(new Error(`listen ${code}: ${msg} ${p}`), { code })));
    if (servers.has(p) || fs.existsSync(p)) {
      fail('EADDRINUSE', 'address already in use');
      return this;
    }
    if (!fs.existsSync(path.dirname(p))) {
      fail('ENOENT', 'no such file or directory');
      return this;
    }
    fs.writeFileSync(p, '');
    servers.set(p, this);
    this.socketPath = p;
    this.listening = true;
    setImmediate(() => {
      cb?.();
      this.emit('listening');
    });
    return this;
  }

  /** @internal Accept a client: returns the client end. */
  accept(): MemSocket {
    const client = new MemSocket();
    const server = new MemSocket();
    client.peer = server;
    server.peer = client;
    this.connections.add(server);
    server.once('close', () => this.connections.delete(server));
    setImmediate(() => {
      this.emit('connection', server);
      client.emit('connect');
      client.emit('ready');
    });
    return client;
  }

  close(cb?: (err?: Error) => void): this {
    if (this.socketPath) {
      servers.delete(this.socketPath);
      try {
        fs.rmSync(this.socketPath, { force: true });
      } catch {
        /* gone already */
      }
    }
    this.listening = false;
    for (const c of this.connections) c.destroy();
    setImmediate(() => {
      cb?.();
      this.emit('close');
    });
    return this;
  }

  address(): string | null {
    return this.socketPath ?? null;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }
}

/**
 * Build the mocked `net` module over the real one.
 * @param real - The real `node:net` module.
 * @returns The module: path sockets in memory, TCP real.
 */
export function createMemNet(real: typeof NodeNet): Record<string, unknown> {
  const isPath = (target: unknown): target is string => typeof target === 'string' && !/^\d+$/.test(target);
  const pathOf = (args: unknown[]): string | undefined => {
    const [a] = args;
    if (isPath(a)) return a;
    if (a && typeof a === 'object' && 'path' in a && isPath((a as { path: unknown }).path)) return (a as { path: string }).path;
    return undefined;
  };

  const connect = (...args: unknown[]) => {
    const target = pathOf(args);
    if (target === undefined) return (real.connect as (...a: unknown[]) => unknown)(...args);
    const listener = args.find((a) => typeof a === 'function') as (() => void) | undefined;
    const p = path.resolve(target);
    const server = servers.get(p);
    if (server) {
      const client = server.accept();
      if (listener) client.once('connect', listener);
      return client;
    }
    const sock = new MemSocket();
    const code = fs.existsSync(p) ? 'ECONNREFUSED' : 'ENOENT';
    setImmediate(() => sock.destroy(Object.assign(new Error(`connect ${code} ${p}`), { code })));
    return sock;
  };

  const createServer = (...args: unknown[]) => {
    const listener = args.find((a) => typeof a === 'function') as ConnectionListener | undefined;
    const mem = new MemServer(listener);
    // A server listens on either a path (memory) or a port (real TCP).
    let realServer: NodeNet.Server | undefined;
    const listen = mem.listen.bind(mem);
    (mem as unknown as { listen: (...a: unknown[]) => unknown }).listen = (...largs: unknown[]) => {
      if (isPath(largs[0])) return listen(largs[0], largs.find((a) => typeof a === 'function') as (() => void) | undefined);
      realServer = (real.createServer as (...a: unknown[]) => NodeNet.Server)(...args);
      for (const ev of ['listening', 'error', 'close', 'connection']) realServer.on(ev, (...e) => mem.emit(ev, ...e));
      (mem as unknown as Record<string, unknown>).close = (cb?: () => void) => realServer!.close(cb);
      (mem as unknown as Record<string, unknown>).address = () => realServer!.address();
      realServer.listen(...(largs as []));
      return mem;
    };
    return mem;
  };

  return { ...real, connect, createConnection: connect, createServer, Socket: real.Socket, Server: real.Server };
}
