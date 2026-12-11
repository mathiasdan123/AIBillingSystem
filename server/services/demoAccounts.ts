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
