/**
 * The one way payer and clearinghouse modules make an HTTP request.
 *
 * Outside the demo environment this is the platform `fetch`, unchanged.
 * In the demo environment it refuses before any connection is opened.
 */
import { isOutboundBlocked, refuseOutbound } from './demoOutbound';

export function payerFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
  if (isOutboundBlocked()) {
    return Promise.reject(refuseOutbound('payer'));
  }
  return fetch(input, init);
}
