import { isIP } from 'node:net';
import type { BrowserGuardrailDecision } from './browser-types.js';

function hostname(url: URL): string {
  return url.hostname.replace(/\.$/, '');
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export function isSameLoopbackPort(a: string, b: string): boolean {
  const left = URL.parse(a);
  const right = URL.parse(b);
  return !!left && !!right && /^https?:$/.test(left.protocol) && left.protocol === right.protocol
    && isLoopback(hostname(left)) && isLoopback(hostname(right)) && left.port === right.port;
}

const signInHosts = new Set(['accounts.google.com', 'myaccount.google.com', 'login.microsoftonline.com', 'appleid.apple.com']);
const paymentHosts = new Set(['checkout.stripe.com', 'pay.google.com', 'adyen.com', 'braintreepayments.com']);

function within(host: string, domain: string): boolean {
  return host === domain || host.endsWith('.' + domain);
}

function privateAddress(host: string): boolean {
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
      || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (host.startsWith('[')) {
    // URL canonicalizes IPv4-mapped IPv6 literals to two hexadecimal groups.
    const mapped = /^\[::ffff:([\da-f]+):([\da-f]+)\]$/.exec(host);
    if (mapped) {
      const high = parseInt(mapped[1], 16);
      const low = parseInt(mapped[2], 16);
      return privateAddress([high >> 8, high & 255, low >> 8, low & 255].join('.'));
    }
    return host === '[::]' || /^\[(?:f[cd]|fe[89ab])/.test(host);
  }
  return host === 'metadata.google.internal' || host.endsWith('.localhost');
}

export function evaluateBrowserNavigation(rawUrl: string, options: { allowedOrigin?: string } = {}): BrowserGuardrailDecision {
  const url = URL.parse(rawUrl);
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
  if (isLoopback(host) ? !isSameLoopbackPort(rawUrl, options.allowedOrigin ?? '') : privateAddress(host)) {
    return { allowed: false, action: 'blocked_ssrf', reason: 'This local or private network destination is outside the authorized origin.' };
  }
  return { allowed: true, action: 'allow' };
}

const dangerousExtension = /\.(?:exe|msi|dmg|pkg|bat|cmd|ps1|sh|dll|so|dylib|html?|svg|xml|wasm)$/i;

export function isBlockedBrowserDownload(filenameOrUrl: string): boolean {
  let path = filenameOrUrl;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(filenameOrUrl)) path = URL.parse(filenameOrUrl)?.pathname ?? path;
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
