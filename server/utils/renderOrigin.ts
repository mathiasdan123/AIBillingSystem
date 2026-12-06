/**
 * True when a request origin is a site hosted on Render: an https origin
 * whose host name ends in .onrender.com. The origin is parsed and its host
 * name compared, so a look-alike that only contains that text does not pass.
 */
export function isRenderHostedOrigin(origin: unknown): boolean {
  if (typeof origin !== 'string') return false;
  try {
    const { protocol, hostname } = new URL(origin);
    return protocol === 'https:' && hostname.endsWith('.onrender.com');
  } catch {
    return false;
  }
}
