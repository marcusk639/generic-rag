import { isIPv4 } from "node:net";

export { isIPv4 };

const IPIFY_URL = "https://api.ipify.org";
const TIMEOUT_MS = 10_000;

/**
 * The caller's public IPv4 address from api.ipify.org (plain text).
 * `fetchFn` is injectable for tests; the real call is never made in the suite.
 */
export async function publicIp(fetchFn: typeof fetch = fetch): Promise<string> {
  const response = await fetchFn(IPIFY_URL, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(
      `Could not detect the public IP: ${IPIFY_URL} answered HTTP ${response.status}`,
    );
  }
  const ip = (await response.text()).trim();
  if (!isIPv4(ip)) {
    throw new Error(
      `Could not detect the public IP: ${IPIFY_URL} did not answer an IPv4 address; pass --ip`,
    );
  }
  if (!isPublicUnicastIPv4(ip)) {
    throw new Error(
      `Could not detect the public IP: ${IPIFY_URL} answered a non-public IPv4 address; pass --ip`,
    );
  }
  return ip;
}

/**
 * A routable unicast IPv4: not 0/8 (0.0.0.0 means "all Azure services" on
 * Postgres), 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16,
 * or 224.0.0.0 and above (multicast, reserved, broadcast).
 */
export function isPublicUnicastIPv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a = 0, b = 0] = ip.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  return true;
}
