import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { assert } from "../manifest.ts";

const HOSTS_CACHED_MAX = 500;
const LOOKUP_TIMEOUT_MS = 3_000;
const LOCAL_NAME_PATTERN = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home\.arpa)$/;

const privateRanges = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) privateRanges.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) privateRanges.addSubnet(network, prefix, "ipv6");

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  assert(family === 4 || family === 6, "private address check needs an IP address");
  assert(address.length <= 64, "IP address must stay bounded");
  return privateRanges.check(address, family === 4 ? "ipv4" : "ipv6");
}

export function isLocalHost(hostname: string): boolean {
  assert(hostname.length <= 300, "hostname must stay bounded");
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  assert(host.length <= hostname.length, "normalized hostname cannot grow");
  if (isIP(host) !== 0) return isPrivateAddress(host);
  return host.length === 0 || LOCAL_NAME_PATTERN.test(host) || !host.includes(".");
}

export class EgressGuard {
  private readonly verdicts = new Map<string, Promise<boolean>>();

  allows(url: URL): Promise<boolean> {
    assert(url.protocol.length > 0, "egress check needs a protocol");
    if (url.protocol !== "http:" && url.protocol !== "https:") return Promise.resolve(false);
    if (isLocalHost(url.hostname)) return Promise.resolve(false);
    const known = this.verdicts.get(url.hostname);
    if (known !== undefined) return known;
    if (this.verdicts.size >= HOSTS_CACHED_MAX) return Promise.resolve(false);
    const verdict = this.resolvesPublicly(url.hostname);
    this.verdicts.set(url.hostname, verdict);
    assert(this.verdicts.size <= HOSTS_CACHED_MAX, "egress verdicts must stay bounded");
    return verdict;
  }

  private async resolvesPublicly(hostname: string): Promise<boolean> {
    assert(hostname.length > 0, "egress lookup needs a hostname");
    if (isIP(hostname.replace(/^\[|\]$/g, "")) !== 0) return true;
    const timeout = new Promise<null>((done) => setTimeout(done, LOOKUP_TIMEOUT_MS, null));
    const found = await Promise.race([
      lookup(hostname, { all: true }).catch(() => null), timeout,
    ]);
    assert(found === null || Array.isArray(found), "egress lookup returns addresses");
    return found !== null && found.length > 0 &&
      found.every((entry) => !isPrivateAddress(entry.address));
  }
}
