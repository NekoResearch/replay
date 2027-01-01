import { lookup } from "node:dns/promises";
import { connect, createServer, isIP, type Server, type Socket } from "node:net";
import { assert } from "../manifest.ts";

const CONNECTIONS_MAX = 512;
const HANDSHAKE_BYTES_MAX = 600;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const LOOKUP_TIMEOUT_MS = 3_000;
const REFUSED_LINGER_MS = 500;
const CONNECT_TIMEOUT_MS = 15_000;
const LOCAL_NAME_PATTERN = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home\.arpa)$/;
const REPLY = { ok: 0, failure: 1, blocked: 2, refused: 5, unsupported: 7 } as const;

const PRIVATE_NETWORKS_V4 = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const;

function numberV4(address: string): number {
  assert(isIP(address) === 4, "an IPv4 number needs an IPv4 address");
  const value = address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
  assert(value >= 0 && value < 2 ** 32, "an IPv4 number must fit in 32 bits");
  return value;
}

function isPrivateV4(address: string): boolean {
  const value = numberV4(address);
  assert(PRIVATE_NETWORKS_V4.length > 0, "private networks must be listed");
  return PRIVATE_NETWORKS_V4.some(([network, prefix]) => {
    const size = 2 ** (32 - prefix);
    return Math.floor(value / size) === Math.floor(numberV4(network) / size);
  });
}

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) return isPrivateV4(address);
  const plain = new URL(`http://[${address.split("%")[0]}]`).hostname.slice(1, -1);
  const first = plain.startsWith(":") ? 0 : Number.parseInt(plain.split(":")[0] ?? "0", 16);
  assert(plain.length > 1 && plain.length <= 39, "an IPv6 address must be normalized");
  assert(first >= 0 && first <= 0xffff, "an IPv6 group must fit in 16 bits");
  const isGlobal = first >= 0x2000 && first < 0x4000;
  const isTunnel = first === 0x2002 || /^2001:0?:/.test(plain);
  return !isGlobal || isTunnel;
}

export function isLocalHost(hostname: string): boolean {
  assert(hostname.length <= 300, "hostname must stay bounded");
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  assert(host.length <= hostname.length, "normalized hostname cannot grow");
  if (isIP(host) !== 0) return isPrivateAddress(host);
  return host.length === 0 || LOCAL_NAME_PATTERN.test(host) || !host.includes(".");
}

async function publicAddress(host: string): Promise<string | null> {
  assert(host.length > 0, "egress lookup needs a host");
  if (isLocalHost(host)) return null;
  if (isIP(host) !== 0) return host;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((done) => {
    timer = setTimeout(done, LOOKUP_TIMEOUT_MS, null);
  });
  const found = await Promise.race([lookup(host, { all: true }).catch(() => null), timeout]);
  clearTimeout(timer);
  assert(found === null || Array.isArray(found), "egress lookup returns addresses");
  if (found === null || found.some((entry) => isPrivateAddress(entry.address))) return null;
  return (found.find((entry) => entry.family === 4) ?? found[0])?.address ?? null;
}

interface SocksRequest {
  readonly command: number;
  readonly host: string;
  readonly port: number;
  readonly size: number;
}

function parseRequest(bytes: Buffer): SocksRequest | null {
  const kind = bytes[3];
  const start = kind === 3 ? 5 : 4;
  const length = kind === 1 ? 4 : kind === 4 ? 16 : bytes[4] ?? 0;
  const size = start + length + 2;
  if (bytes.length < Math.max(size, 7)) return null;
  const raw = bytes.subarray(start, start + length);
  const groups = Array.from({ length: 8 }, (_, index) =>
    kind === 4 ? raw.readUInt16BE(index * 2).toString(16) : "");
  const host = kind === 1 ? raw.join(".") : kind === 4 ? groups.join(":") : raw.toString("latin1");
  const port = bytes.readUInt16BE(start + length);
  assert(size <= HANDSHAKE_BYTES_MAX, "a connection request must stay bounded");
  assert(port >= 0 && port <= 65_535, "a port must fit in 16 bits");
  return { command: bytes[1] ?? 0, host: host.replace(/^\[|\]$/g, ""), port, size };
}

function reply(socket: Socket, code: number): void {
  assert(code >= 0 && code <= 8, "a SOCKS reply code must be known");
  if (!socket.writable) return;
  const bytes = Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
  if (code === REPLY.ok) {
    socket.write(bytes);
    return;
  }
  socket.resume();
  socket.end(bytes);
  setTimeout(() => socket.destroy(), REFUSED_LINGER_MS).unref();
}

export class EgressProxy {
  private readonly sockets = new Set<Socket>();
  private readonly target: URL;
  private server: Server | null = null;

  constructor(origin: string, private readonly onBlocked: (address: string) => void) {
    this.target = new URL(origin);
    assert(this.target.hostname.length > 0, "an egress proxy needs a target host");
    assert(typeof onBlocked === "function", "an egress proxy reports what it blocks");
  }

  async start(): Promise<string> {
    assert(this.server === null, "an egress proxy starts once");
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", done);
    });
    const address = server.address();
    assert(address !== null && typeof address === "object", "an egress proxy needs a port");
    return `socks5://127.0.0.1:${address.port}`;
  }

  get openSockets(): number {
    assert(this.sockets.size <= CONNECTIONS_MAX * 2, "proxied sockets must stay bounded");
    return this.sockets.size;
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    const forget = (): void => void this.sockets.delete(socket);
    socket.on("error", () => { socket.destroy(); forget(); });
    socket.on("close", forget);
    assert(this.sockets.size <= CONNECTIONS_MAX * 2, "proxied sockets must stay bounded");
  }

  private accept(client: Socket): void {
    if (this.server === null || this.sockets.size >= CONNECTIONS_MAX) {
      client.destroy();
      return;
    }
    this.track(client);
    client.setTimeout(HANDSHAKE_TIMEOUT_MS, () => client.destroy());
    let pending = Buffer.alloc(0);
    let greeted = false;
    const read = (chunk: Buffer): void => {
      pending = Buffer.concat([pending, chunk]);
      if (pending[0] !== 5 || pending.length > HANDSHAKE_BYTES_MAX) return void client.destroy();
      if (!greeted) {
        const size = 2 + (pending[1] ?? HANDSHAKE_BYTES_MAX);
        if (pending.length < size) return;
        greeted = true;
        pending = pending.subarray(size);
        client.write(Buffer.from([5, 0]));
        if (pending.length === 0) return;
      }
      const request = parseRequest(pending);
      if (request === null) return;
      client.off("data", read);
      client.pause();
      client.setTimeout(0);
      void this.forward(client, request, pending.subarray(request.size));
    };
    client.on("data", read);
    assert(this.sockets.has(client), "an accepted socket must be tracked");
  }

  private isTarget(host: string, port: number): boolean {
    const targetHost = this.target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const targetPort = Number(this.target.port) || (this.target.protocol === "https:" ? 443 : 80);
    assert(targetPort > 0, "the target needs a port");
    if (port !== targetPort) return false;
    if (isIP(targetHost) !== 6 || isIP(host) !== 6) return host.toLowerCase() === targetHost;
    const expanded = new URL(`http://[${host}]`).hostname;
    assert(expanded.startsWith("["), "an IPv6 host stays bracketed");
    return expanded === this.target.hostname;
  }

  private async forward(client: Socket, request: SocksRequest, rest: Buffer): Promise<void> {
    const { command, host, port } = request;
    if (command !== 1 || host.length === 0) return reply(client, REPLY.unsupported);
    const address = this.isTarget(host, port) ? host : await publicAddress(host);
    if (address === null) {
      this.onBlocked(`${host}:${port}`);
      return reply(client, REPLY.blocked);
    }
    if (client.destroyed || this.server === null) return;
    const upstream = connect({ host: address, port });
    this.track(upstream);
    upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy());
    let connected = false;
    upstream.on("connect", () => {
      connected = true;
      upstream.setTimeout(0);
      reply(client, REPLY.ok);
      if (rest.length > 0) upstream.write(rest);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on("close", () => connected ? client.destroy() : reply(client, REPLY.refused));
    client.on("close", () => upstream.destroy());
    assert(address.length > 0, "a forwarded connection needs an address");
  }

  close(): void {
    this.server?.close();
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    assert(this.server === null, "a closed egress proxy has no server");
  }
}
