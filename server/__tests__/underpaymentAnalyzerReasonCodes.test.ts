/**
 * The analyzer's text for a reason code must carry that code's published
 * meaning: it is shown to the biller as the explanation and the suggested
 * action. Four codes once carried the meaning of a different code.
 */
import { describe, it, expect } from 'vitest';
import { analyzeAdjustment } from '../services/underpaymentAnalyzer';
import { getReasonCodeDescription } from '../services/edi835Parser';

describe('reason codes 22, 23, 24, 50 and 97', () => {
  it('22 is coordination of benefits, not a coverage or medical necessity question', () => {
    const a = analyzeAdjustment('CO', '22', 100);
    expect(a.description).toBe('This care may be covered by another payer per coordination of benefits');
    expect(a.explanation).toMatch(/another insurer/);
    expect(a.recommendedAction).toMatch(/primary payer/);
    expect(`${a.explanation} ${a.recommendedAction}`).not.toMatch(/medical necessity/i);
  });

  it('23 is the effect of a prior payer, and capitation is 24', () => {
    const prior = analyzeAdjustment('OA', '23', 60);
    expect(prior.description).toMatch(/prior payer adjudication/);
    expect(`${prior.description} ${prior.explanation} ${prior.recommendedAction}`).not.toMatch(/capitat/i);
    const capitation = analyzeAdjustment('CO', '24', 60);
    expect(capitation.description).toMatch(/capitation agreement/);
    expect(capitation.explanation).toMatch(/per-member-per-month/);
  });

  it('50 is medical necessity, and the suggested action does not propose other codes', () => {
    const a = analyzeAdjustment('CO', '50', 100);
    expect(a.description).toMatch(/medical necessity/);
    expect(a.recommendedAction).toMatch(/clinical documentation/);
    expect(a.recommendedAction).not.toMatch(/alternative/i);
  });

  it('97 is bundling into another service, not "not a covered benefit"', () => {
    const a = analyzeAdjustment('CO', '97', 100);
    expect(a.description).toMatch(/included in the payment\/allowance for another service/);
    expect(a.explanation).toMatch(/bundled/);
    expect(`${a.description} ${a.explanation}`).not.toMatch(/not a covered benefit|not provided/i);
  });

  it('the two tables agree on what each of these codes means', () => {
    const shared: Record<string, RegExp> = {
      '22': /another payer/i,
      '23': /prior payer/i,
      '24': /capitation/i,
      '50': /medical necessity/i,
      '97': /another service/i,
    };
    for (const [code, meaning] of Object.entries(shared)) {
      expect(getReasonCodeDescription(code), code).toMatch(meaning);
      expect(analyzeAdjustment('CO', code, 1).description, code).toMatch(meaning);
    }
  });

  it('no suggested action for these codes uses optimization wording or proposes alternative coding', () => {
    for (const code of ['22', '23', '24', '50', '96', '97']) {
      const a = analyzeAdjustment('CO', code, 1);
      expect(`${a.explanation} ${a.recommendedAction}`, code).not.toMatch(/optimi[sz]|maximi[sz]|alternative (cpt|coding)/i);
    }
  });
});
