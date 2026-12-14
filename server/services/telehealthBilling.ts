/**
 * How a telehealth visit is billed on the 837P.
 *
 * A claim flagged `isTelehealth` is filed with place of service 10
 * (telehealth provided in the patient's home) and modifier 95 (synchronous
 * audio-video) on every service line. Everything else keeps place of service
 * 11 and its own modifiers untouched.
 *
 * Kept pure, with no storage or network, so the rule is unit-testable and the
 * one place the 837P builder asks.
 *
 * Known limits (payer policy varies; the biller can still edit lines):
 *  - POS 10 assumes the patient is at home. A patient at another location
 *    needs POS 02, which the app does not capture yet.
 *  - Audio-only visits are billed with 93, not 95. Not modelled.
 */

export const POS_OFFICE = '11';
export const POS_TELEHEALTH_HOME = '10';
export const MODIFIER_TELEHEALTH = '95';

/** Telehealth modifiers a user may already have chosen on purpose. */
const EXPLICIT_TELEHEALTH_MODIFIERS = new Set(['95', 'GT', 'GQ', '93', 'FQ']);
/** The 837P allows at most four modifiers per service line. */
const MAX_MODIFIERS = 4;

export function resolvePlaceOfService(isTelehealth: boolean | null | undefined, requested?: string | null): string {
  if (isTelehealth) return POS_TELEHEALTH_HOME;
  return requested || POS_OFFICE;
}

/**
 * Modifiers for one service line. Telehealth appends 95 unless the line
 * already carries a telehealth modifier (the user's explicit choice wins) or
 * the line is already full. Modifiers are upper-cased and de-duplicated.
 */
export function resolveLineModifiers(
  existing: ReadonlyArray<string | null | undefined> | null | undefined,
  isTelehealth: boolean | null | undefined,
): string[] {
  const out: string[] = [];
  for (const m of existing ?? []) {
    const v = String(m ?? '').trim().toUpperCase();
    if (v && !out.includes(v)) out.push(v);
  }
  if (isTelehealth && !out.some((m) => EXPLICIT_TELEHEALTH_MODIFIERS.has(m)) && out.length < MAX_MODIFIERS) {
    out.push(MODIFIER_TELEHEALTH);
  }
  return out;
}
