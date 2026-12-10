/**
 * Demo environment: no real email, SMS or payer traffic.
 *
 * Every transport is intercepted here, so nothing in this file can reach a
 * real service in either mode:
 *   - SMTP: a local TCP listener that counts connections
 *   - SES / SNS: the AWS SDK clients are replaced and count sends
 *   - Twilio: the client module is replaced and counts sends
 *   - payer HTTP: the platform fetch is replaced and counts requests
 *
 * Each action runs twice with full (fake) credentials configured: once with
 * the demo switch on, where every interceptor must stay at zero and no
 * action may report success; and once with it off, where the same action
 * must reach its interceptor. The second run is what makes the first one
 * meaningful.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import net from 'net';
import { readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';

const h = vi.hoisted(() => ({
  ses: { built: 0, sends: 0 },
  sns: { built: 0, sends: 0 },
  twilio: { built: 0, sends: 0 },
}));

vi.mock('@aws-sdk/client-sesv2', () => ({
  SESv2Client: class {
    constructor() { h.ses.built += 1; }
    async send() { h.ses.sends += 1; return { MessageId: 'intercepted-ses' }; }
  },
  SendEmailCommand: class { input: unknown; constructor(input: unknown) { this.input = input; } },
}));
vi.mock('@aws-sdk/client-sns', () => ({
  SNSClient: class {
    constructor() { h.sns.built += 1; }
    async send() { h.sns.sends += 1; return { MessageId: 'intercepted-sns' }; }
  },
  PublishCommand: class { input: unknown; constructor(input: unknown) { this.input = input; } },
}));
vi.mock('twilio', () => ({
  default: () => {
    h.twilio.built += 1;
    return { messages: { create: async () => { h.twilio.sends += 1; return { sid: 'intercepted-twilio' }; } } };
  },
}));
vi.mock('../services/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../services/notificationPreferencesService', () => ({
  getOutboundEmailBlock: async () => ({ blocked: false }),
  shouldSendNotification: async () => ({ channels: { sms: true, email: true }, inQuietHours: false }),
}));
vi.mock('../storage', () => ({ storage: { getPractice: async () => undefined } }));
vi.mock('../db', () => ({ db: {}, getPool: async () => ({}) }));

const SERVER_DIR = path.resolve(__dirname, '..');
let smtp: net.Server;
let smtpPort = 0;
let smtpConnections = 0;
const fetchMock = vi.fn(async () => new Response(JSON.stringify({ items: [], transactions: [] }), {
  status: 200,
  headers: { 'content-type': 'application/json' },
}));

const MANAGED_ENV = [
  'DEMO_ENVIRONMENT', 'EMAIL_PROVIDER', 'SMS_PROVIDER', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER',
  'SMTP_PASS', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER', 'STEDI_API_KEY',
];
const saved: Record<string, string | undefined> = {};

function configure(options: { demo: boolean; email?: 'smtp' | 'ses'; sms?: 'twilio' | 'sns' | 'none' }) {
  for (const name of MANAGED_ENV) delete process.env[name];
  if (options.demo) process.env.DEMO_ENVIRONMENT = 'true';
  // Fake credentials for every channel: the block must hold even when a
  // transport is fully configured.
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtpPort);
  process.env.SMTP_USER = 'fixture-user';
  process.env.SMTP_PASS = 'fixture-pass';
  if (options.email === 'ses') process.env.EMAIL_PROVIDER = 'aws';
  if (options.sms !== 'none') {
    process.env.TWILIO_ACCOUNT_SID = 'ACfixture';
    process.env.TWILIO_AUTH_TOKEN = 'fixture-token';
    process.env.TWILIO_PHONE_NUMBER = '+15550000000';
  }
  if (options.sms === 'sns') process.env.SMS_PROVIDER = 'aws';
  process.env.STEDI_API_KEY = 'fixture-key';
  vi.resetModules();
}

const totals = () => ({
  smtp: smtpConnections,
  ses: h.ses.sends,
  sesClients: h.ses.built,
  sns: h.sns.sends,
  snsClients: h.sns.built,
  twilio: h.twilio.sends,
  twilioClients: h.twilio.built,
  fetch: fetchMock.mock.calls.length,
});
const ZERO = { smtp: 0, ses: 0, sesClients: 0, sns: 0, snsClients: 0, twilio: 0, twilioClients: 0, fetch: 0 };

/** Runs an action; reports whether it claimed success, and the error if it threw. */
async function outcome(action: () => Promise<unknown>): Promise<{ claimedSuccess: boolean; error?: any; value?: any }> {
  try {
    const value: any = await action();
    const claimedSuccess = Boolean(
      value && (value.success === true || value.ok === true || value.healthy === true || value.messageId || (Array.isArray(value.accepted) && value.accepted.length > 0)),
    );
    return { claimedSuccess, value };
  } catch (error) {
    return { claimedSuccess: false, error };
  }
}

const MAIL = { from: 'app@example.test', to: 'fixture.person@example.test', subject: 'Fixture', text: 'Fixture body', html: '<p>Fixture body</p>' };
const SMTP_CONFIG = () => ({ host: '127.0.0.1', port: smtpPort, secure: false, auth: { user: 'fixture-user', pass: 'fixture-pass' }, connectionTimeout: 2000, greetingTimeout: 2000 });

type Channel = 'smtp' | 'ses' | 'sns' | 'twilio' | 'fetch';
interface Action { name: string; channel: Channel; email?: 'smtp' | 'ses'; sms?: 'twilio' | 'sns'; run: () => Promise<unknown> }

const ACTIONS: Action[] = [
  // ---- email
  { name: 'shared email transporter (SMTP)', channel: 'smtp', email: 'smtp', run: async () => (await import('../services/emailTransportFactory')).createEmailTransporter(SMTP_CONFIG()).sendMail(MAIL) },
  { name: 'shared email transporter (SES)', channel: 'ses', email: 'ses', run: async () => (await import('../services/emailTransportFactory')).createEmailTransporter(SMTP_CONFIG()).sendMail(MAIL) },
  { name: 'direct SMTP transporter (the two call sites that build their own)', channel: 'smtp', email: 'smtp', run: async () => (await import('../services/emailTransportFactory')).createDirectSmtpTransporter(SMTP_CONFIG()).sendMail(MAIL) },
  { name: 'emailService.sendEmailImmediate (SES)', channel: 'ses', email: 'ses', run: async () => (await import('../services/emailService')).sendEmailImmediate({ to: MAIL.to, subject: MAIL.subject, html: MAIL.html, text: MAIL.text } as any) },
  { name: 'email.sendTestEmail (SES)', channel: 'ses', email: 'ses', run: async () => (await import('../email')).sendTestEmail(MAIL.to) },
  // ---- SMS
  { name: 'smsService.sendSMS (Twilio configured)', channel: 'twilio', sms: 'twilio', run: async () => (await import('../services/smsService')).sendSMS('5551230000', 'Fixture reminder') },
  { name: 'smsService.sendSMSWithPreferenceCheck (Twilio configured)', channel: 'twilio', sms: 'twilio', run: async () => (await import('../services/smsService')).sendSMSWithPreferenceCheck('5551230000', 'Fixture reminder', 1, 'appointmentReminders' as any) },
  { name: 'smsService.sendSMS (SNS provider)', channel: 'sns', sms: 'sns', run: async () => (await import('../services/smsService')).sendSMS('5551230000', 'Fixture reminder') },
  { name: 'direct Twilio client (the one call site that builds its own)', channel: 'twilio', sms: 'twilio', run: async () => { const client = await (await import('../services/smsService')).createDirectTwilioClient('ACfixture', 'fixture-token'); const sent = await client.messages.create({ body: 'Fixture', from: '+15550000000', to: '+15551230000' }); return { success: Boolean(sent.sid) }; } },
  { name: 'awsSnsSmsService.sendSMS called directly', channel: 'sns', sms: 'sns', run: async () => (await import('../services/awsSnsSmsService')).sendSMS('5551230000', 'Fixture reminder') },
  // ---- payer
  { name: 'payerFetch', channel: 'fetch', run: async () => (await import('../services/payerHttp')).payerFetch('https://payer.example.test/x', { method: 'GET' }).then((r) => ({ success: r.ok })) },
  { name: 'stediService.searchPayers', channel: 'fetch', run: async () => ({ success: Array.isArray(await (await import('../services/stediService')).searchPayers('fixture payer')) }) },
  {
    name: 'stediService.checkEligibility', channel: 'fetch',
    run: async () => (await import('../services/stediService')).checkEligibility({
      payer: { id: '60054', name: 'Fixture Payer' }, provider: { npi: '1234567893', organizationName: 'Fixture Practice' },
      subscriber: { memberId: 'FIXTURE1', firstName: 'Fixture', lastName: 'Person', dateOfBirth: '1990-01-01' },
    } as any),
  },
  { name: 'stediEraService.pollTransactions', channel: 'fetch', run: async () => ({ success: Boolean(await (await import('../services/stediEraService')).pollTransactions({ apiKey: 'fixture-key', startDateTime: new Date('2026-01-01T00:00:00Z') } as any)) }) },
  { name: 'stediEraService.fetch835Report', channel: 'fetch', run: async () => ({ success: Boolean(await (await import('../services/stediEraService')).fetch835Report({ apiKey: 'fixture-key', transactionId: 'fixture-tx' } as any)) }) },
  { name: 'claimLifecycleService.listLifecycleClaims', channel: 'fetch', run: async () => ({ success: Boolean(await (await import('../services/claimLifecycleService')).listLifecycleClaims({ apiKey: 'fixture-key' } as any)) }) },
  { name: 'stediEnrollmentService.findStediProviderByNpi', channel: 'fetch', run: async () => (await import('../services/stediEnrollmentService')).findStediProviderByNpi('fixture-key', '1234567893') },
  { name: 'stediEnrollmentService.createStediProvider', channel: 'fetch', run: async () => (await import('../services/stediEnrollmentService')).createStediProvider('fixture-key', { npi: '1234567893', name: 'Fixture Practice', taxId: '000000000', taxIdType: 'EIN' } as any) },
  { name: 'StediAdapter.healthCheck', channel: 'fetch', run: async () => new (await import('../payer-integrations/adapters/payers/StediAdapter')).StediAdapter('fixture-key').healthCheck() },
];

beforeAll(async () => {
  for (const name of MANAGED_ENV) saved[name] = process.env[name];
  smtp = net.createServer((socket) => {
    smtpConnections += 1;
    socket.on('error', () => {});
    socket.end('421 fixture listener: closing\r\n');
  });
  await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve));
  smtpPort = (smtp.address() as net.AddressInfo).port;
  vi.stubGlobal('fetch', fetchMock);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const name of MANAGED_ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  await new Promise<void>((resolve) => smtp.close(() => resolve()));
});

beforeEach(() => {
  smtpConnections = 0;
  h.ses.built = 0; h.ses.sends = 0;
  h.sns.built = 0; h.sns.sends = 0;
  h.twilio.built = 0; h.twilio.sends = 0;
  fetchMock.mockClear();
});

describe('demo switch ON: fully configured transports are never used', () => {
  it.each(ACTIONS)('$name -> no transport call, not reported as sent', async (action) => {
    configure({ demo: true, email: action.email, sms: action.sms });
    const result = await outcome(action.run);
    expect(totals()).toEqual(ZERO);
    expect(result.claimedSuccess, JSON.stringify(result.value)).toBe(false);
  });

  it('a refused email or payer call fails with the demo error; a refused SMS returns a failed result', async () => {
    configure({ demo: true, email: 'ses', sms: 'twilio' });
    const { createEmailTransporter } = await import('../services/emailTransportFactory');
    const { payerFetch } = await import('../services/payerHttp');
    const { sendSMS } = await import('../services/smsService');
    await expect(createEmailTransporter(SMTP_CONFIG()).sendMail(MAIL)).rejects.toMatchObject({ code: 'DEMO_OUTBOUND_BLOCKED', channel: 'email' });
    await expect(payerFetch('https://payer.example.test/x')).rejects.toMatchObject({ code: 'DEMO_OUTBOUND_BLOCKED', channel: 'payer' });
    expect(await sendSMS('5551230000', 'Fixture reminder')).toEqual({ success: false, error: 'Text messages are not sent from the demo environment' });
    expect(totals()).toEqual(ZERO);
  });

  it('callback-style sendMail is refused the same way', async () => {
    configure({ demo: true, email: 'smtp' });
    const { createEmailTransporter } = await import('../services/emailTransportFactory');
    const error: any = await new Promise((resolve) => createEmailTransporter(SMTP_CONFIG()).sendMail(MAIL, (err) => resolve(err)));
    expect(error?.code).toBe('DEMO_OUTBOUND_BLOCKED');
    expect(totals()).toEqual(ZERO);
  });

  it('every "is it configured" question answers no, so callers take their not-configured path', async () => {
    configure({ demo: true, email: 'ses', sms: 'sns' });
    expect((await import('../services/emailTransportFactory')).isEmailTransportConfigured()).toBe(false);
    expect((await import('../email')).isEmailConfigured()).toBe(false);
    expect((await import('../services/emailService')).isSmtpConfigured()).toBe(false);
    expect((await import('../services/smsService')).isSMSConfigured()).toBe(false);
    expect((await import('../services/awsSnsSmsService')).isSnsSmsAvailable()).toBe(false);
  });

  it('the refusal log carries the channel and nothing about the message', async () => {
    configure({ demo: true, email: 'ses', sms: 'twilio' });
    const logger = (await import('../services/logger')).default as any;
    logger.warn.mockClear();
    await outcome(async () => (await import('../services/emailTransportFactory')).createEmailTransporter(SMTP_CONFIG()).sendMail(MAIL));
    await outcome(async () => (await import('../services/smsService')).sendSMS('5551230000', 'Fixture reminder'));
    const logged = JSON.stringify(logger.warn.mock.calls);
    expect(logger.warn.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const secret of [MAIL.to, MAIL.subject, 'Fixture body', '5551230000', 'Fixture reminder']) {
      expect(logged).not.toContain(secret);
    }
  });

  describe.each([
    ['Twilio configured', 'twilio'],
    ['SNS provider selected', 'sns'],
    ['no provider configured', 'none'],
  ] as const)('SMS in demo, %s', (_label, sms) => {
    const REFUSED = { success: false, error: 'Text messages are not sent from the demo environment' };
    const NUMBER = '5551230000';
    const TEXT = 'Fixture reminder for Fixture Person';

    it('every SMS entry point returns the explicit failed result: no send, no success, no mock id', async () => {
      configure({ demo: true, sms });
      const service = await import('../services/smsService');
      const results = [
        await service.sendSMS(NUMBER, TEXT),
        await service.sendSMSWithPreferenceCheck(NUMBER, TEXT, 1, 'appointmentReminders' as any),
        await service.sendSMSWithPreferenceCheck(NUMBER, TEXT),
        await service.sendAppointmentReminderSMS(NUMBER, 'Fixture', new Date('2026-12-20T15:00:00Z'), 'Fixture Practice'),
        await service.default.sendSMS(NUMBER, TEXT),
        await (await import('../services/awsSnsSmsService')).sendSMS(NUMBER, TEXT),
      ];
      for (const result of results) {
        expect(result).toEqual(REFUSED);
        expect(JSON.stringify(result)).not.toMatch(/mock-|skipped/);
      }
      expect(service.isSMSConfigured()).toBe(false);
      expect(totals()).toEqual(ZERO);
    });

    it('neither the number nor the message reaches the console or the log', async () => {
      configure({ demo: true, sms });
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
      const logger = (await import('../services/logger')).default as any;
      for (const fn of Object.values(logger) as any[]) fn.mockClear();
      const service = await import('../services/smsService');
      await service.sendSMS(NUMBER, TEXT);
      await service.sendSMSWithPreferenceCheck(NUMBER, TEXT, 1, 'appointmentReminders' as any);
      await service.sendAppointmentReminderSMS(NUMBER, 'Fixture', new Date('2026-12-20T15:00:00Z'), 'Fixture Practice');
      const written = JSON.stringify([
        ...spies.flatMap((spy) => spy.mock.calls),
        ...Object.values(logger).flatMap((fn: any) => fn.mock.calls),
      ]);
      spies.forEach((spy) => spy.mockRestore());
      expect(written).not.toContain(NUMBER);
      expect(written).not.toContain('Fixture reminder');
      expect(written).not.toContain('Fixture Person');
      expect(written).not.toContain('SMS Mock');
      // The refusal itself is recorded, by channel only.
      expect(logger.warn).toHaveBeenCalledWith('Demo environment: outbound call refused', { channel: 'sms' });
    });
  });
});

describe('demo switch OFF (control): the same actions reach their transport (intercepted here)', () => {
  it.each(ACTIONS)('$name -> reaches $channel', async (action) => {
    configure({ demo: false, email: action.email, sms: action.sms });
    await outcome(action.run);
    const seen = totals();
    expect(seen[action.channel], JSON.stringify(seen)).toBeGreaterThan(0);
  });

  it('configuration questions answer as before', async () => {
    configure({ demo: false, email: 'ses', sms: 'sns' });
    expect((await import('../services/emailTransportFactory')).isEmailTransportConfigured()).toBe(true);
    expect((await import('../services/smsService')).isSMSConfigured()).toBe(true);
    expect((await import('../services/awsSnsSmsService')).isSnsSmsAvailable()).toBe(true);
  });

  it('the SMS console mock is unchanged with the switch off: an unconfigured provider answers with a mock id', async () => {
    configure({ demo: false, sms: 'none' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await (await import('../services/smsService')).sendSMS('5551230000', 'Fixture reminder');
    const printed = JSON.stringify(log.mock.calls);
    log.mockRestore();
    expect(result.success).toBe(true);
    expect(result.messageId).toMatch(/^mock-/);
    expect(printed).toContain('[SMS Mock]');
    expect(totals()).toEqual(ZERO);
  });

  it('payerFetch is the platform fetch: same arguments, same response', async () => {
    configure({ demo: false });
    const { payerFetch } = await import('../services/payerHttp');
    const init = { method: 'POST', body: '{}' };
    const response = await payerFetch('https://payer.example.test/x', init);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('https://payer.example.test/x', init);
    expect(response.status).toBe(200);
  });

  it('the direct SMTP transporter is plain nodemailer: no recipient guard is added', async () => {
    configure({ demo: false, email: 'smtp' });
    const { createDirectSmtpTransporter } = await import('../services/emailTransportFactory');
    const transporter = createDirectSmtpTransporter(SMTP_CONFIG());
    expect(Object.prototype.hasOwnProperty.call(transporter, 'sendMail')).toBe(false);
  });
});

describe('source rules: no transport is built outside the guarded modules', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry !== '__tests__' && entry !== 'node_modules') walk(full);
      } else if (full.endsWith('.ts')) files.push(full);
    }
  };
  walk(SERVER_DIR);
  const rel = (file: string) => path.relative(SERVER_DIR, file);
  const matching = (pattern: RegExp) => files.filter((file) => pattern.test(readFileSync(file, 'utf8'))).map(rel).sort();

  it('nodemailer transporters are built only in the transport factory', () => {
    expect(matching(/createTransport\(/)).toEqual(['services/emailTransportFactory.ts']);
  });

  it('SES, SNS and Twilio clients are built only in their service modules', () => {
    expect(matching(/new SESv2?Client\(/)).toEqual(['services/emailTransportFactory.ts']);
    expect(matching(/new SNSClient\(/)).toEqual(['services/awsSnsSmsService.ts']);
    expect(matching(/import\(['"]twilio['"]\)|from ['"]twilio['"]|require\(['"]twilio['"]\)/)).toEqual(['services/smsService.ts']);
  });

  it('payer and clearinghouse modules make requests only through payerFetch', () => {
    const payerModules = files.filter((file) => {
      const name = rel(file);
      return name !== 'services/payerHttp.ts' && (
        name.startsWith('payer-integrations/') || /^services\/(stedi|claimLifecycle)/.test(name)
      );
    });
    expect(payerModules.length).toBeGreaterThan(8);
    const bare = payerModules.filter((file) => /(?<![\w.])fetch\(/.test(readFileSync(file, 'utf8').replace(/\/\/.*$/gm, ''))).map(rel);
    expect(bare).toEqual([]);
  });

  it('no other server module names a payer or clearinghouse host in a request', () => {
    const others = files.filter((file) => {
      const text = readFileSync(file, 'utf8');
      return /stedi\.com/.test(text) && /(?<![\w.])fetch\(/.test(text.replace(/\/\/.*$/gm, ''));
    }).map(rel);
    expect(others).toEqual([]);
  });
});
