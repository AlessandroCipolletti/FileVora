import { isIP } from 'node:net';

export type BlockReason =
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'multicast'
  | 'metadata'
  | 'unspecified'
  | 'reserved';

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.google.com',
  'metadata.goog',
  'instance-data',
]);

/** True when the hostname is a cloud metadata name, before DNS. */
export function isMetadataHost(hostname: string): boolean {
  return METADATA_HOSTS.has(hostname.toLowerCase().replace(/\.+$/, ''));
}

/**
 * Decode a hostname that is an IPv4 address, including decimal, hex, octal,
 * and short forms. Returns a dotted quad, or null when it is not an address.
 */
export function decodeIPv4Hostname(hostname: string): string | null {
  const value = hostname.trim().toLowerCase();
  if (value.includes(':')) return null;
  const parts = value.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  if (parts.some((part) => part.length === 0)) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    const parsed = readPart(part);
    if (parsed === null) return null;
    numbers.push(parsed);
  }
  let packed = 0;
  for (let index = 0; index < numbers.length; index += 1) {
    const last = index === numbers.length - 1;
    const bits = last ? 32 - 8 * index : 8;
    const shift = last ? 0 : 24 - 8 * index;
    const part = numbers[index] ?? 0;
    if (part < 0 || part >= 2 ** bits) return null;
    packed |= part << shift;
  }
  return quad(packed >>> 0);
}

function readPart(part: string): number | null {
  if (/^0x[0-9a-f]+$/.test(part)) return Number.parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8);
  if (/^\d+$/.test(part)) return Number.parseInt(part, 10);
  return null;
}

function quad(packed: number): string {
  return [
    (packed >>> 24) & 0xff,
    (packed >>> 16) & 0xff,
    (packed >>> 8) & 0xff,
    packed & 0xff,
  ].join('.');
}

/** Why an IP cannot be used as a remote origin. Null means it is a public address. */
export function blockReason(address: string): BlockReason | null {
  const mapped = mappedIPv4(address);
  if (mapped) return blockIPv4(mapped);
  if (isIP(address) === 6) return blockIPv6(address);
  const v4 = isIP(address) === 4 ? address : decodeIPv4Hostname(address);
  if (!v4) return null;
  return blockIPv4(v4);
}

function mappedIPv4(address: string): string | null {
  const lower = address.toLowerCase();
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted?.[1]) return decodeIPv4Hostname(dotted[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hex?.[1] || !hex[2]) return null;
  const high = Number.parseInt(hex[1], 16);
  const low = Number.parseInt(hex[2], 16);
  return quad(((high << 16) | low) >>> 0);
}

function blockIPv4(address: string): BlockReason | null {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part)))
    return 'reserved';
  const [a = 0, b = 0, c = 0, d = 0] = parts;
  const value = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  if (a === 169 && b === 254 && c === 169 && d === 254) return 'metadata';
  if (a === 169 && b === 254 && c === 170 && d === 2) return 'metadata';
  if (a === 100 && b === 100 && c === 100 && d === 200) return 'metadata';
  // Oracle Cloud instance metadata.
  if (a === 192 && b === 0 && c === 0 && d === 192) return 'metadata';
  // Azure WireServer (host agent endpoint reachable from every Azure VM).
  if (a === 168 && b === 63 && c === 129 && d === 16) return 'metadata';
  if (a === 0) return 'unspecified';
  if (a === 127) return 'loopback';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 169 && b === 254) return 'link-local';
  // Shared address space (CGNAT), RFC 6598.
  if (a === 100 && b >= 64 && b <= 127) return 'private';
  // Benchmarking networks, RFC 2544 (used on lab and interconnect links).
  if (a === 198 && (b === 18 || b === 19)) return 'private';
  // IETF protocol assignments (RFC 6890), documentation (RFC 5737), and
  // the deprecated 6to4 relay anycast (RFC 7526): never a file origin.
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'reserved';
  if (a === 198 && b === 51 && c === 100) return 'reserved';
  if (a === 203 && b === 0 && c === 113) return 'reserved';
  if (a === 192 && b === 88 && c === 99) return 'reserved';
  if (a >= 224 && a <= 239) return 'multicast';
  if (a >= 240 || value === 0xff_ff_ff_ff) return 'reserved';
  return null;
}

/** The IPv4 address carried by two hextets. */
function embeddedIPv4(high: number, low: number): string {
  return quad(((high << 16) | low) >>> 0);
}

function blockIPv6(address: string): BlockReason | null {
  const expanded = expandIPv6(address);
  if (!expanded) return 'reserved';
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] =
    expanded;
  const zeros = (from: number, to: number) =>
    expanded.slice(from, to).every((part) => part === 0);
  if (zeros(0, 8)) return 'unspecified';
  if (zeros(0, 7) && h7 === 1) return 'loopback';
  // IPv4-mapped ::ffff:0:0/96 and IPv4-translated ::ffff:0:0:0/96 (SIIT):
  // the IPv4 rules apply to the embedded address.
  if (zeros(0, 5) && h5 === 0xffff) return blockIPv4(embeddedIPv4(h6, h7));
  if (zeros(0, 4) && h4 === 0xffff && h5 === 0)
    return blockIPv4(embeddedIPv4(h6, h7));
  // Deprecated IPv4-compatible ::/96 (and the rest of ::/8): never an origin.
  if (h0 === 0) return 'reserved';
  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052): a NAT64 gateway
  // forwards to the embedded IPv4 address, so its rules apply.
  if (h0 === 0x64 && h1 === 0xff9b && zeros(2, 6))
    return blockIPv4(embeddedIPv4(h6, h7));
  // Local-use NAT64 64:ff9b:1::/48 (RFC 8215): translation is site-defined.
  if (h0 === 0x64 && h1 === 0xff9b && h2 === 1) return 'reserved';
  // 6to4 2002::/16 (RFC 3056): the relay forwards to the embedded IPv4.
  if (h0 === 0x2002) return blockIPv4(embeddedIPv4(h1, h2));
  // Teredo 2001::/32, documentation 2001:db8::/32 and 3fff::/20,
  // discard-only 100::/64.
  if (h0 === 0x2001 && (h1 === 0 || h1 === 0xdb8)) return 'reserved';
  if (h0 === 0x3fff && h1 <= 0x0fff) return 'reserved';
  if (h0 === 0x100 && h1 === 0 && h2 === 0 && h3 === 0) return 'reserved';
  if (h0 >= 0xfe80 && h0 <= 0xfebf) return 'link-local';
  // Deprecated site-local fec0::/10 (RFC 3879), routed like private space.
  if (h0 >= 0xfec0 && h0 <= 0xfeff) return 'private';
  if (h0 >= 0xfc00 && h0 <= 0xfdff) {
    if (h0 === 0xfd00 && h1 === 0xec2 && zeros(2, 7) && h7 === 0x254)
      return 'metadata';
    return 'private';
  }
  if ((h0 & 0xff00) === 0xff00) return 'multicast';
  return null;
}

/**
 * Eight hextets of an IPv6 address, or null when it is not one. A trailing
 * dotted IPv4 part (`::ffff:127.0.0.1`) counts as two hextets; a zone
 * (`%en0`) is ignored.
 */
function expandIPv6(address: string): number[] | null {
  let lower = address.toLowerCase().split('%')[0] ?? '';
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted?.[1] && dotted[2]) {
    if (isIP(dotted[2]) !== 4) return null;
    const [a = 0, b = 0, c = 0, d = 0] = dotted[2].split('.').map(Number);
    lower = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = lower.split('::');
  if (halves.length > 2) return null;
  const parse = (side: string) =>
    side.length === 0
      ? []
      : side
          .split(':')
          .map((part) =>
            /^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : NaN,
          );
  const left = parse(halves[0] ?? '');
  const right = halves.length === 2 ? parse(halves[1] ?? '') : [];
  if ([...left, ...right].some((part) => !Number.isInteger(part))) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  if (halves.length === 2 && missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}
