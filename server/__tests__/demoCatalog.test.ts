/**
 * The demo-only explanation for edits to the shared catalogs. Outside the
 * demo environment it must do nothing at all.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DEMO_CATALOG_MESSAGES, DEMO_CATALOG_READ_ONLY_CODE, refuseDemoCatalogEdit } from '../services/demoCatalog';

const fakeRes = () => {
  const res: any = { status: vi.fn(() => res), json: vi.fn(() => res) };
  return res;
};
const was = process.env.DEMO_ENVIRONMENT;
afterEach(() => {
  if (was === undefined) delete process.env.DEMO_ENVIRONMENT;
  else process.env.DEMO_ENVIRONMENT = was;
});

describe('demo catalog edits', () => {
  it('outside the demo environment: returns false and sends nothing', () => {
    for (const value of [undefined, '', 'false', '0', 'no']) {
      if (value === undefined) delete process.env.DEMO_ENVIRONMENT;
      else process.env.DEMO_ENVIRONMENT = value;
      for (const what of Object.keys(DEMO_CATALOG_MESSAGES) as Array<keyof typeof DEMO_CATALOG_MESSAGES>) {
        const res = fakeRes();
        expect(refuseDemoCatalogEdit(res, what), `${value} ${what}`).toBe(false);
        expect(res.status).not.toHaveBeenCalled();
        expect(res.json).not.toHaveBeenCalled();
      }
    }
  });

  it('in the demo environment: a 403 with the demo code and a plain sentence', () => {
    process.env.DEMO_ENVIRONMENT = 'true';
    for (const what of Object.keys(DEMO_CATALOG_MESSAGES) as Array<keyof typeof DEMO_CATALOG_MESSAGES>) {
      const res = fakeRes();
      expect(refuseDemoCatalogEdit(res, what)).toBe(true);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ message: DEMO_CATALOG_MESSAGES[what], code: DEMO_CATALOG_READ_ONLY_CODE, demo: true });
      expect(DEMO_CATALOG_MESSAGES[what]).toMatch(/^This is a demo\./);
    }
  });

  it('each route that can reach a shared-catalog write asks first, before the write', () => {
    const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '..', 'routes', file), 'utf8');
    const sessions = read('sessions.ts');
    expect(sessions.indexOf("refuseDemoCatalogEdit(res, 'diagnosisCode')")).toBeGreaterThan(0);
    expect(sessions.indexOf("refuseDemoCatalogEdit(res, 'diagnosisCode')")).toBeLessThan(sessions.indexOf('storage.createIcd10Code('));
    const insurance = read('insurance.ts');
    expect(insurance.indexOf("refuseDemoCatalogEdit(res, 'payer')")).toBeGreaterThan(0);
    expect(insurance.indexOf("refuseDemoCatalogEdit(res, 'payer')")).toBeLessThan(insurance.indexOf('storage.findOrCreateInsurance('));
    const mapping = read('payer-mapping.ts');
    expect(mapping.indexOf("refuseDemoCatalogEdit(res, 'payerSearch')")).toBeLessThan(mapping.indexOf('await searchPayers('));
    expect(mapping.indexOf("refuseDemoCatalogEdit(res, 'payerSearch')")).toBeGreaterThan(0);
  });
});
