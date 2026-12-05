import { promises as dns, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import type { BrowserGuardrailDecision } from './browser-types.js';

function parseUrl(raw: string): URL | null {
  try { return new URL(raw); } catch { return null; }
}

function hostname(url: URL): string {
  return url.hostname.replace(/\.$/, '');
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export function isSameLoopbackPort(a: string, b: string): boolean {
  const left = parseUrl(a);
  const right = parseUrl(b);
  return !!left && !!right && /^https?:$/.test(left.protocol) && left.protocol === right.protocol
    && isLoopback(hostname(left)) && isLoopback(hostname(right)) && left.port === right.port;
}

const signInHosts = new Set(['accounts.google.com', 'myaccount.google.com', 'login.microsoftonline.com', 'appleid.apple.com']);
const paymentHosts = new Set(['checkout.stripe.com', 'pay.google.com', 'adyen.com', 'braintreepayments.com']);

function within(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain);
}

function canonicalIp(ip: string): string {
  const address = ip.replace(/^\[|\]$/g, '');
  if (isIP(address) !== 6) return address;
  // URL compresses IPv6 and represents IPv4-mapped literals with two hexadecimal groups.
  const host = new URL('http://[' + address.split('%')[0] + ']').hostname;
  const mapped = /^\[::ffff:([\da-f]+):([\da-f]+)\]$/.exec(host);
  if (!mapped) return host;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

export function isPrivateIpAddress(ip: string): boolean {
  const host = canonicalIp(ip);
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
      || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  return host === '[::]' || host === '[::1]' || /^\[(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/.test(host);
}

function blockedAddress(): BrowserGuardrailDecision {
  return { allowed: false, action: 'blocked_ssrf', reason: 'This local or private network destination is outside the authorized origin.' };
}

export function evaluateBrowserNavigation(rawUrl: string, options: { allowedOrigin?: string } = {}): BrowserGuardrailDecision {
  const url = parseUrl(rawUrl);
  if (!url || !/^https?:$/.test(url.protocol)) {
    return { allowed: false, action: 'blocked_ssrf', reason: 'Navigation requires an HTTP or HTTPS URL.' };
  }
  const host = hostname(url);
  if (signInHosts.has(host) || within(host, 'okta.com') || within(host, 'auth0.com')) {
    return { allowed: false, action: 'sign_in_handoff', reason: 'Sign-in requires human control.' };
  }
  if (paymentHosts.has(host) || within(host, 'paypal.com')) {
    return { allowed: false, action: 'payment_blocked', reason: 'Payment navigation is blocked.' };
  }
  if (host === 'metadata.google.internal' || host.endsWith('.localhost')
    || (isLoopback(host) ? !isSameLoopbackPort(rawUrl, options.allowedOrigin ?? '') : isPrivateIpAddress(host))) {
    return blockedAddress();
  }
  return { allowed: true, action: 'allow' };
}

export type BrowserDnsLookup = (host: string, options: { all: true }) => Promise<LookupAddress[]>;

export async function evaluateBrowserNavigationWithDns(rawUrl: string, options: {
  allowedOrigin?: string; lookup?: BrowserDnsLookup;
} = {}): Promise<BrowserGuardrailDecision> {
  const decision = evaluateBrowserNavigation(rawUrl, options);
  if (!decision.allowed && decision.action !== 'sign_in_handoff') return decision;
  const host = hostname(new URL(rawUrl));
  if (isIP(host.replace(/^\[|\]$/g, ''))) return decision;
  try {
    const lookup: BrowserDnsLookup = options.lookup ?? dns.lookup;
    const addresses = await lookup(host, { all: true });
    const local = isSameLoopbackPort(rawUrl, options.allowedOrigin ?? '');
    for (const { address } of addresses) {
      if (isPrivateIpAddress(address) && !(local && isLoopback(canonicalIp(address)))) return blockedAddress();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOTFOUND' && code !== 'EAI_AGAIN') {
      return { allowed: false, action: 'blocked_ssrf', reason: 'The destination address could not be verified.' };
    }
  }
  return decision;
}

const dangerousExtension = /\.(?:exe|msi|dmg|pkg|bat|cmd|ps1|sh|dll|so|dylib|html?|svg|xml|wasm)$/i;

export function isBlockedBrowserDownload(filenameOrUrl: string): boolean {
  let path = filenameOrUrl;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(filenameOrUrl)) path = parseUrl(filenameOrUrl)?.pathname ?? path;
  try { path = decodeURIComponent(path); } catch { /* Check the literal filename. */ }
  return dangerousExtension.test(path.replace(/[.\s]+$/, ''));
}

export function sanitizeBrowserLogText(text: string): string {
  return text
    .replace(/\b(?:set-cookie|cookie|authorization)["']?\s*[:=][^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gi, '[REDACTED]')
    .replace(/\bBearer[ \t]+[A-Za-z\d._~+/=-]+/gi, '[REDACTED]')
    .replace(/\beyJ[A-Za-z\d_-]*\.[A-Za-z\d_-]+\.[A-Za-z\d_-]*/g, '[REDACTED]');
}

export function sanitizeBrowserHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers)
    .filter(([key, value]) => value !== undefined && !/^(?:cookie|set-cookie|authorization)$/i.test(key.trim()))
    .map(([key, value]) => [key, sanitizeBrowserLogText(Array.isArray(value) ? value.join(', ') : value!)]));
}
