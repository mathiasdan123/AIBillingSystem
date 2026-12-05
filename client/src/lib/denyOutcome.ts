/**
 * What the biller is told after marking a claim denied. The server runs the
 * same steps a payer's denial gets (triage, an appeal draft when triage
 * calls for one, a follow-up task) and reports what happened; this turns
 * that report into the toast. A draft that did not pass the readiness check
 * is never described as ready.
 */
export interface DenyResponse {
  appealGenerated?: boolean;
  appeal?: {
    id?: number;
    ready?: boolean | null;
    readinessIssues?: string[] | null;
    deadline?: { date?: string | null; basis?: string | null } | null;
  } | null;
  triage?: { label?: string; nextStep?: string; draftAppeal?: boolean } | null;
  followUpCreated?: boolean;
  denialStepsError?: string | null;
}

export function describeDenyOutcome(data: DenyResponse | null | undefined): { title: string; description: string } {
  const task = data?.followUpCreated ? " A follow-up task was added." : "";
  const appeal = data?.appeal;
  if (data?.appealGenerated && appeal) {
    const deadline = appeal.deadline?.date
      ? ` Filing deadline ${appeal.deadline.date}${appeal.deadline.basis ? ` (${appeal.deadline.basis})` : ""}.`
      : "";
    const number = appeal.id != null ? ` #${appeal.id}` : "";
    if (appeal.ready) {
      return {
        title: "Claim denied. Appeal draft ready for review",
        description: `Appeal${number} is on the claim's Appeals tab. Review it before sending.${deadline}${task}`,
      };
    }
    const count = appeal.readinessIssues?.length ?? 0;
    const missing = count > 0 ? `${count} ${count === 1 ? "item" : "items"} to complete before it can be sent.` : "It is not ready to send yet.";
    return {
      title: "Claim denied. Appeal draft started",
      description: `Appeal${number} is on the claim's Appeals tab. ${missing}${deadline}${task}`,
    };
  }
  if (appeal && !data?.appealGenerated) {
    return {
      title: "Claim marked as denied",
      description: `The claim's existing appeal${appeal.id != null ? ` #${appeal.id}` : ""} was kept.${task}`,
    };
  }
  if (data?.triage && data.triage.draftAppeal === false && data.triage.label) {
    return {
      title: "Claim marked as denied",
      description: `Triage: ${data.triage.label}. ${data.triage.nextStep ?? ""} No appeal was drafted.${task}`.replace(/\s+/g, " ").trim(),
    };
  }
  if (data?.denialStepsError) {
    return {
      title: "Claim marked as denied",
      description: "The triage and appeal draft steps did not finish. You can create the appeal from the claim.",
    };
  }
  return {
    title: "Claim marked as denied",
    description: `No appeal draft could be prepared. You can create the appeal from the claim.${task}`,
  };
}
