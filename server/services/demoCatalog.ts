/**
 * Demo environment: the shared catalogs are read-only.
 *
 * CPT codes, diagnosis codes, the payer list and the payer crosswalk are
 * shared by every visitor and are loaded by the demo migration only; the
 * application's database login cannot write to them. A request that would
 * add to or change one of them is answered here, before any statement is
 * sent, with a plain explanation rather than a failed database write.
 *
 * Outside the demo environment none of this applies: `refuseDemoCatalogEdit`
 * returns false and the caller carries on exactly as before.
 */
import type { Response } from 'express';
import { isDemoEnvironment } from './demoEnvironment';

/** What the client looks for to show the explanation as an explanation, not an error. */
export const DEMO_CATALOG_READ_ONLY_CODE = 'demo_catalog_read_only';

export const DEMO_CATALOG_MESSAGES = {
  diagnosisCode:
    'This is a demo. The shared diagnosis code list is read-only here, so new codes cannot be added. Choose a code from the list to continue.',
  payer:
    'This is a demo. The shared payer list is read-only here, so payers cannot be added. Choose one of the sample payers to continue.',
  payerSearch:
    'This is a demo. The payer directory search is turned off here and nothing is sent to a clearinghouse. Choose one of the sample payers to continue.',
} as const;

/**
 * In the demo environment: answer with the explanation and return true.
 * Anywhere else: do nothing and return false.
 */
export function refuseDemoCatalogEdit(res: Response, what: keyof typeof DEMO_CATALOG_MESSAGES): boolean {
  if (!isDemoEnvironment()) return false;
  res.status(403).json({ message: DEMO_CATALOG_MESSAGES[what], code: DEMO_CATALOG_READ_ONLY_CODE, demo: true });
  return true;
}
