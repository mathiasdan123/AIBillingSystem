/**
 * The demo sign-in accounts: who they are and what a freshly created one
 * looks like. Used by the demo sign-in route (which creates them) and by the
 * nightly demo reset (which puts them back to this state).
 */
export interface DemoAccount {
  password: string;
  firstName: string;
  lastName: string;
  role: string;
}

const demoAdminPassword = process.env.DEMO_ADMIN_PASSWORD || 'demo1234';
const demoReviewerPassword = process.env.DEMO_REVIEWER_PASSWORD || 'TherapyDemo2024#';

export const DEMO_ACCOUNTS: Record<string, DemoAccount> = {
  'demo@therapybill.com': { password: demoAdminPassword, firstName: 'Demo', lastName: 'Admin', role: 'admin' },
  'reviewer1@demo.com': { password: demoReviewerPassword, firstName: 'Reviewer', lastName: 'Demo', role: 'admin' },
  'reviewer2@demo.com': { password: demoReviewerPassword, firstName: 'Reviewer', lastName: 'Two', role: 'admin' },
};

/** The addresses of the demo sign-in accounts, lower case. */
export const DEMO_ACCOUNT_EMAILS: ReadonlySet<string> = new Set(Object.keys(DEMO_ACCOUNTS));

/** True when the address is one of the demo sign-in accounts. */
export function isDemoAccountEmail(email: string | null | undefined): boolean {
  return typeof email === 'string' && DEMO_ACCOUNT_EMAILS.has(email.toLowerCase().trim());
}

/**
 * The role a demo sign-in account is created with and restored to inside
 * the dedicated demo environment: enough for the sample-data tour (patients,
 * calendar, notes, claims and the practice's figures) and nothing that
 * manages users or settings. Outside that environment the account keeps the
 * role listed above, as before.
 */
export const DEMO_ENVIRONMENT_ACCOUNT_ROLE = 'billing';

export function demoAccountBaselineRole(email: string, inDemoEnvironment: boolean): string {
  return inDemoEnvironment ? DEMO_ENVIRONMENT_ACCOUNT_ROLE : DEMO_ACCOUNTS[email.toLowerCase().trim()].role;
}
