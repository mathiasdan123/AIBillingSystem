/**
 * Outbound block for the demo environment.
 *
 * The demo environment holds made-up people. Nothing it does may reach a
 * real inbox, a real phone or a real payer. Its task definition carries no
 * credentials for those services (the startup checks refuse them), so the
 * ordinary "not configured" paths already apply. This module is the second
 * layer: the places that own a real transport ask it first, so a send is
 * refused there even if configuration were present.
 *
 * A refused send is a failure, never a success: callers get an error (or a
 * failed result) and must not record the message as sent.
 */
import { isDemoEnvironment } from './demoEnvironment';
import logger from './logger';

export type OutboundChannel = 'email' | 'sms' | 'payer';

export const DEMO_OUTBOUND_BLOCKED_CODE = 'DEMO_OUTBOUND_BLOCKED';

const MESSAGES: Record<OutboundChannel, string> = {
  email: 'Email is not sent from the demo environment',
  sms: 'Text messages are not sent from the demo environment',
  payer: 'Payer connections are not available in the demo environment',
};

export class DemoOutboundBlockedError extends Error {
  readonly code = DEMO_OUTBOUND_BLOCKED_CODE;
  readonly channel: OutboundChannel;

  constructor(channel: OutboundChannel) {
    super(MESSAGES[channel]);
    this.name = 'DemoOutboundBlockedError';
    this.channel = channel;
  }
}

/** True when real email, SMS and payer traffic must be refused. */
export function isOutboundBlocked(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDemoEnvironment(env);
}

/**
 * Record a refused send and return the error to throw or report. Only the
 * channel is logged: no address, number, message text or request body.
 */
export function refuseOutbound(channel: OutboundChannel): DemoOutboundBlockedError {
  logger.warn('Demo environment: outbound call refused', { channel });
  return new DemoOutboundBlockedError(channel);
}

export function outboundBlockedMessage(channel: OutboundChannel): string {
  return MESSAGES[channel];
}
