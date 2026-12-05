import { describe, it, expect } from "vitest";
import { describeDenyOutcome } from "../denyOutcome";

describe("describeDenyOutcome", () => {
  it("a draft that passed the readiness check is offered for review, with its deadline and basis", () => {
    const out = describeDenyOutcome({
      appealGenerated: true,
      appeal: { id: 42, ready: true, readinessIssues: [], deadline: { date: "2027-01-19", basis: "Denial date + 60 days (estimated)" } },
      followUpCreated: true,
    });
    expect(out.title).toBe("Claim denied. Appeal draft ready for review");
    expect(out.description).toBe(
      "Appeal #42 is on the claim's Appeals tab. Review it before sending. Filing deadline 2027-01-19 (Denial date + 60 days (estimated)). A follow-up task was added.",
    );
  });

  it("a draft that did not pass is never called ready, and says how much is missing", () => {
    const out = describeDenyOutcome({
      appealGenerated: true,
      appeal: { id: 42, ready: false, readinessIssues: ["Denial date not recorded", "Practice NPI not on file"], deadline: { date: "2027-02-03", basis: "Estimated" } },
    });
    expect(out.title).toBe("Claim denied. Appeal draft started");
    expect(out.description).toContain("2 items to complete before it can be sent.");
    expect(`${out.title} ${out.description}`).not.toMatch(/ready for review|success/i);
    expect(describeDenyOutcome({ appealGenerated: true, appeal: { id: 1, ready: false, readinessIssues: ["x"] } }).description).toContain("1 item to complete");
    expect(describeDenyOutcome({ appealGenerated: true, appeal: { id: 1, ready: null } }).description).toContain("It is not ready to send yet.");
  });

  it("an appeal that already existed is reported as kept, not as newly drafted", () => {
    const out = describeDenyOutcome({ appealGenerated: false, appeal: { id: 7, ready: null }, followUpCreated: false });
    expect(out).toEqual({ title: "Claim marked as denied", description: "The claim's existing appeal #7 was kept." });
  });

  it("a triage verdict that calls for no appeal says so and gives the next step", () => {
    const out = describeDenyOutcome({
      appealGenerated: false,
      appeal: null,
      triage: { label: "Duplicate", nextStep: "Check the original claim's status before doing anything else.", draftAppeal: false },
      followUpCreated: true,
    });
    expect(out.description).toBe(
      "Triage: Duplicate. Check the original claim's status before doing anything else. No appeal was drafted. A follow-up task was added.",
    );
  });

  it("steps that did not finish are reported plainly", () => {
    expect(describeDenyOutcome({ appealGenerated: false, appeal: null, triage: null, denialStepsError: "db down" }).description).toBe(
      "The triage and appeal draft steps did not finish. You can create the appeal from the claim.",
    );
  });

  it("an appeal candidate with no draft says none could be prepared", () => {
    const out = describeDenyOutcome({ appealGenerated: false, appeal: null, triage: { label: "Appeal candidate", draftAppeal: true }, followUpCreated: true });
    expect(out.description).toBe("No appeal draft could be prepared. You can create the appeal from the claim. A follow-up task was added.");
  });

  it("an empty or older response still gives a sensible message", () => {
    expect(describeDenyOutcome(undefined).title).toBe("Claim marked as denied");
    expect(describeDenyOutcome({}).title).toBe("Claim marked as denied");
  });
});
