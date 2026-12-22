import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

/*
 * Address matching shared by trusted proxies (#455) and the admin allowlist
 * (#454). Built on node's BlockList, which does the CIDR arithmetic for IPv4
 * and IPv6 alike.
 */

/** Named groups that can stand in for CIDRs in either setting. */
const ALIASES: Record<string, string[]> = {
  loopback: ['127.0.0.0/8', '::1/128'],
  private: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
};

/**
 * `::ffff:10.0.0.1` is how a dual-stack socket reports an IPv4 peer. Match it
 * as the IPv4 address it is, so `10.0.0.0/8` covers it.
 */
export function normaliseIp(raw: string): string {
  const value = raw.trim().replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  return mapped ? (mapped[1] as string) : value;
}

/** A set of addresses and networks, e.g. `10.0.0.0/8, ::1, loopback`. */
export class CidrList {
  readonly #list = new BlockList();
  readonly entries: readonly string[];

  /** @throws on an entry that is not an IP, a CIDR or a known alias. */
  constructor(entries: readonly string[]) {
    const expanded: string[] = [];
    for (const raw of entries) {
      const entry = raw.trim();
      if (entry === '') continue;
      const alias = ALIASES[entry.toLowerCase()];
      expanded.push(...(alias ?? [entry]));
    }
    for (const entry of expanded) {
      const [address = '', prefixText, ...rest] = entry.split('/');
      const ip = normaliseIp(address);
      const family = isIP(ip);
      const max = family === 4 ? 32 : 128;
      const prefix = prefixText === undefined ? max : Number(prefixText);
      if (family === 0 || rest.length > 0 || !Number.isInteger(prefix) || prefix < 0 || prefix > max || (prefixText !== undefined && !/^\d+$/.test(prefixText))) {
        throw new Error(`"${entry}" is not an IP address, a CIDR (e.g. 10.0.0.0/8, fd00::/8) or one of ${Object.keys(ALIASES).join(', ')}.`);
      }
      this.#list.addSubnet(ip, prefix, family === 4 ? 'ipv4' : 'ipv6');
    }
    this.entries = expanded;
  }

  /** Parse a comma- or whitespace-separated setting. */
  static parse(raw: string | undefined): CidrList {
    return new CidrList((raw ?? '').split(/[\s,]+/));
  }

  get size(): number {
    return this.entries.length;
  }

  has(address: string | undefined): boolean {
    if (!address) return false;
    const ip = normaliseIp(address);
    const family = isIP(ip);
    if (family === 0) return false;
    return this.#list.check(ip, family === 4 ? 'ipv4' : 'ipv6');
  }
}

/**
 * Who is trusted to report the client's address in `X-Forwarded-For`.
 * `'all'` is the legacy `trustProxy: true`; `undefined` trusts no one.
 */
export type ProxyTrust = CidrList | 'all' | undefined;

/**
 * The client's address (#455).
 *
 * The direct peer is always known; `X-Forwarded-For` is only read when that
 * peer is a trusted proxy. It is then walked from the right (the hop nearest to
 * us) past every trusted proxy, and the first address that is not one is the
 * client. Taking the leftmost entry instead would let any client choose its own
 * address by sending the header itself: proxies append, they do not replace.
 */
export function resolveClientIp(req: IncomingMessage, trust: ProxyTrust): string {
  const peer = normaliseIp(req.socket.remoteAddress ?? '') || 'unknown';
  if (trust === undefined) return peer;
  if (trust !== 'all' && !trust.has(peer)) return peer;

  const header = req.headers['x-forwarded-for'];
  const hops = (Array.isArray(header) ? header.join(',') : (header ?? ''))
    .split(',')
    .map((h) => normaliseIp(h))
    .filter((h) => h !== '');
  if (hops.length === 0) return peer;
  if (trust === 'all') return hops[0] as string;

  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i] as string;
    // Garbage in the chain: everything left of it is unverifiable, so stop at
    // the last address a trusted proxy vouched for.
    if (isIP(hop) === 0) return i + 1 < hops.length ? (hops[i + 1] as string) : peer;
    if (!trust.has(hop)) return hop;
  }
  return hops[0] as string;
}
