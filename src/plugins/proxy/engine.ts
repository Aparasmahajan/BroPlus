// InterceptProxy engine (ARCHITECTURE.md §6), built on mockttp.
//
// Starts a local HTTPS-intercepting proxy, points the shared Electron session at
// it, and trusts the generated MITM leaf certs for THIS session only (no OS
// trust-store change). Captures every request/response as an HttpExchange, can
// hold + edit + forward/drop requests (intercept), and resends requests
// (Repeater). The CA private key lives under <configDir>/proxy/ — never in git.
//
// mockttp callback/event payload types vary across versions, so the server and
// its callbacks are typed loosely (`any`) on purpose; shapes are accessed
// defensively.
import * as mockttp from 'mockttp';
import { request } from 'undici';
import { X509Certificate, randomUUID, type KeyObject } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import type { Session } from 'electron';
import type { HttpBody, HttpExchange, HttpRequest, Header } from '../../shared/http-model';

export interface InterceptPaused {
  holdId: string;
  exchange: HttpExchange;
}

interface Decision {
  forward: boolean;
  request?: HttpRequest;
}

interface Pending {
  request: HttpRequest;
  startedAt: number;
}

const HISTORY_MAX = 500;

export class ProxyEngine {
  running = false;
  port = 0;
  intercept = false;
  scope: string[] = [];

  onExchange: (ex: HttpExchange) => void = () => {};
  onPaused: (p: InterceptPaused) => void = () => {};
  /** A held request was decided, let go, or given up by the page. */
  onReleased: (holdId: string) => void = () => {};

  private server: mockttp.Mockttp | null = null;
  private history: HttpExchange[] = [];
  private pending = new Map<string, Pending>();
  private holds = new Map<string, { paused: InterceptPaused; resolve: (d: Decision) => void }>();

  constructor(
    private session: Session,
    private configDir: string,
  ) {}

  // --- CA ------------------------------------------------------------------
  private caDir(): string {
    return join(this.configDir, 'proxy');
  }

  private async loadOrMakeCA(): Promise<{ key: string; cert: string }> {
    const dir = this.caDir();
    await fs.mkdir(dir, { recursive: true });
    const keyP = join(dir, 'ca.key.pem');
    const certP = join(dir, 'ca.cert.pem');
    try {
      await fs.chmod(keyP, 0o600); // older versions left it readable by others
      return { key: await fs.readFile(keyP, 'utf8'), cert: await fs.readFile(certP, 'utf8') };
    } catch {
      const ca = await mockttp.generateCACertificate();
      await fs.writeFile(keyP, ca.key, { mode: 0o600 });
      await fs.writeFile(certP, ca.cert);
      return { key: ca.key, cert: ca.cert };
    }
  }

  async caCertPem(): Promise<string> {
    return (await this.loadOrMakeCA()).cert;
  }

  inScope(url: string): boolean {
    if (!this.scope.length) return true;
    try {
      const h = new URL(url).host;
      return this.scope.some((s) => s && h.includes(s));
    } catch {
      return false;
    }
  }

  // --- Lifecycle -----------------------------------------------------------
  async start(): Promise<void> {
    if (this.running) return;
    fixLocalhost();
    const ca = await this.loadOrMakeCA();
    const server = mockttp.getLocal({ https: ca, cors: false });
    this.server = server;

    server.on('request', async (req: any) => {
      const request: HttpRequest = { method: req.method, url: req.url, headers: toHeaders(req.rawHeaders, req.headers) };
      this.pending.set(req.id, { request, startedAt: Date.now() });
      request.body = toBody(await decoded(req.body));
    });

    server.on('response', async (res: any) => {
      const pend = this.pending.get(res.id);
      if (!pend) return;
      this.pending.delete(res.id);
      if (!this.inScope(pend.request.url)) return;
      const timingMs = Date.now() - pend.startedAt;
      const body = await decoded(res.body);
      this.push({
        ...this.exchangeOf(res.id, pend),
        response: {
          status: res.statusCode,
          statusText: res.statusMessage ?? '',
          headers: toHeaders(res.rawHeaders, res.headers),
          body: { b64: body.toString('base64') },
          timingMs,
        },
      });
    });

    // Gone without a response (page closed, server unreachable): nothing left to hold or wait for.
    server.on('abort', (req: any) => {
      this.release(req.id, { forward: false });
      const pend = this.pending.get(req.id);
      if (!pend) return;
      this.pending.delete(req.id);
      if (this.inScope(pend.request.url)) this.push(this.exchangeOf(req.id, pend, req.error?.message ?? 'No response: the connection was closed'));
    });

    // mockttp rewrites the headers of whatever goes through beforeRequest (lower-case names), so
    // only requests to hold do; the rest pass untouched.
    await server.forUnmatchedRequest().thenPassThrough();
    const toHold = server.forAnyRequest().matching((req) => this.intercept && this.inScope(req.url));
    await toHold.always().thenPassThrough({
      beforeRequest: async (req: any) => {
        const holdId: string = req.id || randomUUID();
        const original: HttpRequest = {
          method: req.method,
          url: req.url,
          headers: toHeaders(req.rawHeaders, req.headers),
          body: toBody(await decoded(req.body)),
        };
        const paused = { holdId, exchange: this.exchangeOf(holdId, { request: original, startedAt: Date.now() }) };
        const decision = await new Promise<Decision>((resolve) => {
          this.holds.set(holdId, { paused, resolve });
          this.onPaused(paused);
        });

        if (!decision.forward) {
          return { response: { statusCode: 504, headers: { 'content-type': 'text/plain' }, body: 'Dropped by Bro_plus' } };
        }
        const er = decision.request;
        // Not edited: let the original through.
        if (!er || JSON.stringify(er) === JSON.stringify(original)) return undefined;
        const pend = this.pending.get(holdId);
        if (pend) pend.request = er; // history shows what was really sent
        const body = bytesOf(er);
        return {
          method: er.method,
          url: er.url,
          headers: headerObject(er.headers),
          // No body now, but there was one: send an empty one, or the original would go out.
          body: body ?? (original.body ? '' : undefined),
        };
      },
    });

    try {
      await server.start();
      this.port = server.port;
      // Only certificates made by our own CA are trusted, and for THIS session only (no OS trust
      // change). Everything else keeps Chromium's verdict: some traffic can go around the proxy.
      const ours = new X509Certificate(ca.cert).publicKey;
      this.session.setCertificateVerifyProc((req, cb) => cb(signedBy(req.certificate.data, ours) ? 0 : -3));
      // <-loopback>: capture localhost too, which Chromium leaves out by default.
      await this.session.setProxy({ proxyRules: `http://127.0.0.1:${this.port}`, proxyBypassRules: '<-loopback>' });
      this.running = true;
    } catch (e) {
      await this.shutDown();
      throw e;
    }
  }

  async stop(): Promise<void> {
    if (this.running) await this.shutDown();
  }

  private async shutDown(): Promise<void> {
    this.running = false;
    this.port = 0;
    await this.session.setProxy({ mode: 'system' }); // Chromium's default, as before start()
    this.session.setCertificateVerifyProc(null);
    this.releaseAll();
    await this.server?.stop();
    this.server = null;
    this.pending.clear();
  }

  // --- Intercept -----------------------------------------------------------
  /** Turning it off lets everything that is still held go on. */
  setIntercept(on: boolean): void {
    this.intercept = on;
    if (!on) this.releaseAll();
  }

  /** Requests waiting for a decision, oldest first. */
  held(): InterceptPaused[] {
    return [...this.holds.values()].map((h) => h.paused);
  }

  resolveHold(holdId: string, forward: boolean, req?: HttpRequest): void {
    this.release(holdId, { forward, request: req });
  }

  private release(holdId: string, decision: Decision): void {
    const hold = this.holds.get(holdId);
    if (!hold) return;
    this.holds.delete(holdId);
    hold.resolve(decision);
    this.onReleased(holdId);
  }

  private releaseAll(): void {
    for (const id of [...this.holds.keys()]) this.release(id, { forward: true });
  }

  private exchangeOf(id: string, p: Pending, notes?: string): HttpExchange {
    const { url } = p.request;
    return {
      id,
      origin: 'proxy',
      request: p.request,
      meta: { startedAt: p.startedAt, host: safeHost(url), scheme: url.startsWith('https') ? 'https' : 'http', notes },
    };
  }

  // --- Repeater ------------------------------------------------------------
  async repeater(req: HttpRequest): Promise<HttpExchange> {
    const started = Date.now();
    // A flat list keeps order and repeated names.
    const headers = req.headers.filter(([k]) => !k.startsWith(':') && !CONNECTION_HEADERS.has(k.toLowerCase())).flat();
    const res = await request(req.url, { method: req.method as never, headers, body: bytesOf(req) });
    const chunks: Buffer[] = [];
    for await (const c of res.body) chunks.push(c as Buffer);
    const buf = await decompress(Buffer.concat(chunks), res.headers['content-encoding']);
    const rh: Header[] = [];
    for (const [k, v] of Object.entries(res.headers)) {
      if (Array.isArray(v)) v.forEach((x) => rh.push([k, x]));
      else if (v != null) rh.push([k, String(v)]);
    }
    const ex: HttpExchange = {
      id: randomUUID(),
      origin: 'repeater',
      request: req,
      response: {
        status: res.statusCode,
        statusText: '',
        headers: rh,
        body: { b64: buf.toString('base64') },
        timingMs: Date.now() - started,
      },
      meta: { startedAt: started, host: safeHost(req.url), scheme: req.url.startsWith('https') ? 'https' : 'http' },
    };
    this.push(ex);
    return ex;
  }

  list(): HttpExchange[] {
    return this.history;
  }
  clear(): void {
    this.history = [];
  }

  private push(ex: HttpExchange): void {
    this.history.unshift(ex);
    if (this.history.length > HISTORY_MAX) this.history.length = HISTORY_MAX;
    this.onExchange(ex);
  }
}

/**
 * To see whether a localhost server is on IPv6, mockttp tries to open its port itself. With several
 * requests at once those attempts collide, it takes IPv6 for a server that isn't there, and the
 * request fails. Ask by connecting instead. (mockttp 3.17; it has no option for this.)
 */
function fixLocalhost(): void {
  try {
    const util = require(join(dirname(require.resolve('mockttp')), 'util', 'socket-util.js'));
    if (typeof util.isLocalPortActive !== 'function') return;
    util.isLocalPortActive = (host: string, port: number) =>
      new Promise<boolean>((resolve) => {
        const s = connect({ host, port, timeout: 1000 });
        const done = (active: boolean) => {
          s.destroy();
          resolve(active);
        };
        s.once('connect', () => done(true));
        s.once('timeout', () => done(false));
        s.on('error', () => done(false));
      });
  } catch {
    /* another version of mockttp, laid out differently */
  }
}

/** About one connection or one exact body: undici sets its own, and refuses or trips over captured ones. */
const CONNECTION_HEADERS = new Set(['connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'content-length', 'upgrade', 'expect']);

/** Was this certificate (PEM) signed with the key of our CA? */
function signedBy(pem: string, ca: KeyObject): boolean {
  try {
    return new X509Certificate(pem).verify(ca);
  } catch {
    return false;
  }
}

/** A mockttp body without its content-encoding; the raw bytes if it can't be decoded. */
async function decoded(body: any): Promise<Buffer> {
  try {
    return (await body.getDecodedBuffer()) ?? body.buffer;
  } catch {
    return body?.buffer ?? Buffer.alloc(0);
  }
}

const DECODERS: Record<string, (b: Buffer) => Promise<Buffer>> = {
  gzip: promisify(zlib.gunzip),
  'x-gzip': promisify(zlib.gunzip),
  br: promisify(zlib.brotliDecompress),
  zstd: promisify(zlib.zstdDecompress),
  deflate: (b) => promisify(zlib.inflate)(b).catch(() => promisify(zlib.inflateRaw)(b)),
};

async function decompress(buf: Buffer, encoding: string | string[] | undefined): Promise<Buffer> {
  const names = String(encoding ?? '').toLowerCase().split(',').map((s) => s.trim()).filter((s) => s && s !== 'identity');
  try {
    let out = buf;
    if (out.length) for (const n of names.reverse()) out = await DECODERS[n](out);
    return out;
  } catch {
    return buf; // unknown or broken: show it as it came
  }
}

/** Text if it is valid UTF-8, else base64, so no byte is lost. */
function toBody(buf: Buffer): HttpBody | undefined {
  if (!buf.length) return undefined;
  const text = buf.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buf) ? { kind: 'text', text } : { kind: 'binary', b64: buf.toString('base64') };
}

function bytesOf(req: HttpRequest): string | Buffer | undefined {
  return req.body?.text ?? (req.body?.b64 ? Buffer.from(req.body.b64, 'base64') : undefined);
}

/** For mockttp: repeated names become a list; the length is left out so it is worked out again. */
function headerObject(headers: Header[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const nameOf = new Map<string, string>();
  for (const [k, v] of headers) {
    const low = k.toLowerCase();
    if (low === 'content-length' || low === 'transfer-encoding') continue;
    if (!nameOf.has(low)) nameOf.set(low, low === 'host' ? low : k);
    const name = nameOf.get(low)!;
    out[name] = name in out ? [out[name], v].flat() : v;
  }
  return out;
}

function toHeaders(rawHeaders: unknown, headers: unknown): Header[] {
  if (Array.isArray(rawHeaders)) {
    return (rawHeaders as [string, string][]).map((p) => [String(p[0]), String(p[1])] as Header);
  }
  const out: Header[] = [];
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (Array.isArray(v)) v.forEach((x) => out.push([k, String(x)]));
      else if (v != null) out.push([k, String(v)]);
    }
  }
  return out;
}

function safeHost(u: string): string {
  try {
    return new URL(u).host;
  } catch {
    return '';
  }
}
