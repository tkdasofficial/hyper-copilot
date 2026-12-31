import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';

export interface UrlValidationResult {
  ok: boolean;
  url?: URL;
  error?: string;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase();
  if (trimmed.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(trimmed.slice(7));
  }

  if (net.isIPv4(trimmed)) {
    const parts = trimmed.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 127) return true; // loopback
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  if (net.isIPv6(trimmed)) {
    if (trimmed === '::1' || trimmed === '::') return true;
    if (trimmed.startsWith('fe80:') || trimmed.startsWith('fe9') || trimmed.startsWith('fea') || trimmed.startsWith('feb')) {
      return true; // link-local
    }
    if (trimmed.startsWith('fc') || trimmed.startsWith('fd')) return true; // unique local
    if (trimmed.startsWith('ff')) return true; // multicast
    return false;
  }

  return true;
}

export function validatePublicUrlSyntax(raw: string): UrlValidationResult {
  if (!raw || typeof raw !== 'string') {
    return { ok: false, error: 'Please provide a valid website URL.' };
  }
  let normalized = raw.trim();
  if (!/^https?:\/\//i.test(normalized)) {
    normalized = `https://${normalized}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return { ok: false, error: 'Invalid URL format.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs with embedded credentials are not allowed.' };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname === 'metadata.google.internal'
  ) {
    return { ok: false, error: 'Local, internal, or metadata hosts cannot be crawled.' };
  }
  if (net.isIP(hostname) && isPrivateOrReservedIp(hostname)) {
    return { ok: false, error: 'Private or reserved IP addresses cannot be crawled.' };
  }
  if (!hostname.includes('.') && !net.isIP(hostname)) {
    return { ok: false, error: 'Please enter a full public domain name (e.g. example.com).' };
  }
  return { ok: true, url: parsed };
}

export async function validatePublicUrlResolved(raw: string): Promise<UrlValidationResult> {
  const syntax = validatePublicUrlSyntax(raw);
  if (!syntax.ok || !syntax.url) return syntax;

  const hostname = syntax.url.hostname;
  if (net.isIP(hostname)) {
    return isPrivateOrReservedIp(hostname)
      ? { ok: false, error: 'Target IP address is private or reserved.' }
      : syntax;
  }

  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!records.length) {
      return { ok: false, error: `Could not resolve DNS for ${hostname}.` };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return { ok: false, error: 'Target domain resolves to a private or reserved network address.' };
      }
    }
    return syntax;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `DNS lookup failed for ${hostname}: ${msg}` };
  }
}

export function isPathInside(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(candidatePath);
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep);
}

export function sanitizeSegment(input: string, fallback = 'default'): string {
  const cleaned = input.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return cleaned || fallback;
}
