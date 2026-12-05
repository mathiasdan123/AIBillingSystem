/**
 * The router-level `/:id` guards on the claim, patient and appointment
 * routers. Every handler below a guard trusts that the record named in the
 * path was checked against the caller's practice. That only holds if the
 * guard and the handler read the path segment as the same number, so the
 * guard accepts one spelling of an id and refuses the rest before any
 * handler runs.
 *
 * The routes are read from each router's own table, so a route added later
 * is covered without touching this file.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const H = vi.hoisted(() => {
  const touched: string[] = [];
  /** A record of some other practice: whatever is asked for, this comes back. */
  const foreign = { id: 42, practiceId: 7, patientId: 42, status: 'denied', deletedAt: null };
  const chain = (label: string): any =>
    new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          touched.push(label);
          return (resolve: any) => resolve([foreign]);
        }
        if (typeof prop === 'symbol') return undefined;
        return chain(label);
      },
      apply() {
        return chain(label);
      },
    });
  const storage = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then' || typeof prop === 'symbol') return undefined;
        return (..._args: unknown[]) => {
          touched.push(`storage.${String(prop)}`);
          return Promise.resolve(foreign);
        };
      },
    },
  );
  return { touched, storage, db: chain('db') };
});

vi.mock('../storage', () => ({ storage: H.storage }));
vi.mock('../db', () => ({ db: H.db, pool: {} }));
vi.mock('../services/logger', () => {
  const l = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  return { default: l, logger: l };
});
vi.mock('../replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: 'user-1' } };
    req.userRole = 'admin';
    req.userPracticeId = 1;
    req.isPlatformAdmin = false;
    next();
  },
}));

import claimsRouter from '../routes/claims';
import patientsRouter from '../routes/patients';
import appointmentsRouter from '../routes/appointments';

const ROUTERS = [
  { name: 'claims', mount: '/api/claims', router: claimsRouter as any, minRoutes: 20 },
  { name: 'patients', mount: '/api/patients', router: patientsRouter as any, minRoutes: 35 },
  { name: 'appointments', mount: '/api/appointments', router: appointmentsRouter as any, minRoutes: 15 },
];

/** Every route whose first segment is the record id: [method, path template]. */
function idRoutes(router: any): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const layer of router.stack) {
    const path = layer.route?.path;
    if (typeof path !== 'string' || !(path === '/:id' || path.startsWith('/:id/'))) continue;
    for (const method of Object.keys(layer.route.methods)) out.push([method, path]);
  }
  return out;
}

function app(mount: string, router: any) {
  const a = express();
  a.use(express.json());
  a.use(mount, router);
  return a;
}

const fill = (template: string, id: string) =>
  template.replace(':id', encodeURIComponent(id)).replace(/:[A-Za-z]+/g, '1');

/** Spellings some parser reads as a number, none of them the accepted one. */
const REFUSED = ['0x2A', '0X2a', '0x000002A', '042', '+42', ' 42', '42.0', '4.2e1', '42abc', '0b101010', '-42', '0'];

beforeEach(() => {
  H.touched.length = 0;
});

describe.each(ROUTERS)('$name: the /:id guard', ({ mount, router, minRoutes }) => {
  const routes = idRoutes(router);

  it('the route table was read (the cases below are not vacuous)', () => {
    expect(routes.length).toBeGreaterThanOrEqual(minRoutes);
  });

  it.each(REFUSED)('"%s" is refused on every /:id route before anything is read or written', async (spelling) => {
    const a = app(mount, router);
    for (const [method, template] of routes) {
      H.touched.length = 0;
      const res = await (request(a) as any)[method](`${mount}${fill(template, spelling)}`).send({});
      expect([method, template, res.status]).toEqual([method, template, 404]);
      expect([method, template, H.touched]).toEqual([method, template, []]);
    }
  });

  it('a plain id of another practice\'s record is still refused on every /:id route', async () => {
    const a = app(mount, router);
    for (const [method, template] of routes) {
      const res = await (request(a) as any)[method](`${mount}${fill(template, '42')}`).send({});
      expect([method, template, res.status]).toEqual([method, template, 404]);
    }
  });
});

describe('sibling routes below the guards are still reached', () => {
  it.each([
    ['claims', '/api/claims', claimsRouter, 'get', '/analytics/by-status'],
    ['patients', '/api/patients', patientsRouter, 'post', '/bulk-eligibility'],
    ['appointments', '/api/appointments', appointmentsRouter, 'get', '/auth-coverage'],
  ])('%s %s%s', async (_n, mount, router, method, path) => {
    const res = await (request(app(mount as string, router)) as any)[method as string](`${mount}${path}`).send({});
    // Reached its own handler: either it answered, or it read something.
    expect(res.status !== 404 || H.touched.length > 0).toBe(true);
  });
});
