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
  return ip;
}
