import { createSocket, type Socket } from 'node:dgram';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import type { SyncRequest, SyncResponse } from '../../shared/sync';
import { REQUEST_AAD, discoveryProof, open, responseAad, seal } from './crypto';

/**
 * The desktop end of sync: one encrypted endpoint on the local network, POST /v1/sync, plus a
 * UDP answer to "where are you?" so a paired phone finds the computer after its address changed.
 * A caller that doesn't know a paired key learns nothing (404, before its body is even read).
 */

const MAX_BODY = 24 * 1024 * 1024;
const PORT_TRIES = 10;

export interface SyncServerHost {
  /** The key with this id (paired device or the code on screen), if any. */
  keyFor(id: string): Buffer | undefined;
  handle(id: string, req: SyncRequest): SyncResponse | { v: 1; bye: true };
}

export class SyncServer {
  private http: Server | null = null;
  private udp: Socket | null = null;
  port = 0;

  constructor(private host: SyncServerHost) {}

  async start(preferred: number, address = '0.0.0.0'): Promise<number> {
    this.stop();
    let lastError: unknown;
    for (let i = 0; i < PORT_TRIES; i++) {
      try {
        await this.listen(preferred ? preferred + i : 0, address);
        this.discovery(address);
        return this.port;
      } catch (e) {
        lastError = e;
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') break;
      }
    }
    throw lastError;
  }

  stop(): void {
    this.http?.close();
    this.http?.closeAllConnections();
    this.http = null;
    try { this.udp?.close(); } catch { /* already closed */ }
    this.udp = null;
  }

  private listen(port: number, address: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = createServer((req, res) => {
        this.onRequest(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(400);
          res.end();
        });
      });
      s.requestTimeout = 30_000;
      s.headersTimeout = 10_000;
      s.maxConnections = 32;
      s.once('error', reject);
      s.listen(port, address, () => {
        s.off('error', reject);
        s.on('error', (e) => console.error('[sync] server', e));
        this.http = s;
        const a = s.address();
        this.port = typeof a === 'object' && a ? a.port : port;
        resolve();
      });
    });
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const id = String(req.headers['x-bro-key'] ?? '');
    const key = /^[0-9a-f]{16}$/.test(id) ? this.host.keyFor(id) : undefined;
    if (req.method !== 'POST' || req.url !== '/v1/sync' || !key) {
      res.writeHead(404, { connection: 'close' });
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) {
        res.writeHead(413, { connection: 'close' });
        res.end();
        return;
      }
      chunks.push(c as Buffer);
    }
    const body = Buffer.concat(chunks);
    let message: SyncRequest;
    try {
      message = open(key, REQUEST_AAD, body) as SyncRequest;
    } catch {
      res.writeHead(403);
      res.end();
      return;
    }
    if (message?.v !== 1 || !message.dev?.id || !Array.isArray(message.recs)) {
      res.writeHead(400);
      res.end();
      return;
    }
    const out = seal(key, responseAad(body.subarray(0, 12)), this.host.handle(id, message));
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': out.length, 'cache-control': 'no-store' });
    res.end(out);
  }

  /** "BRO?<keyId><nonce>" → "BRO!<nonce>:<port>:<proof>", only for keys we know. */
  private discovery(address: string): void {
    const u = createSocket({ type: 'udp4', reuseAddr: true });
    u.on('error', () => { /* no discovery: phones still use the last address */ });
    u.on('message', (msg, from) => {
      const m = /^BRO\?([0-9a-f]{16})([0-9a-f]{32})$/.exec(msg.toString('latin1'));
      const key = m && this.host.keyFor(m[1]);
      if (!m || !key) return;
      u.send(`BRO!${m[2]}:${this.port}:${discoveryProof(key, m[2], this.port)}`, from.port, from.address, () => {});
    });
    u.bind(this.port, address);
    this.udp = u;
  }
}

/** This computer's addresses a phone could reach (container / VM bridges left out). */
export function lanAddresses(): string[] {
  const score = (ip: string) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return Object.entries(networkInterfaces())
    .filter(([name]) => !/^(docker|br-|veth|virbr|vmnet|vboxnet|cni|flannel|lxc|podman)/i.test(name) && !/vEthernet|VirtualBox|VMware/i.test(name))
    .flatMap(([, list]) => list ?? [])
    .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    .map((a) => a.address)
    .sort((a, b) => score(a) - score(b))
    .slice(0, 6);
}
