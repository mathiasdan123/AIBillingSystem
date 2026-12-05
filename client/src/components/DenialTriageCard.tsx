import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage } from "@/lib/apiError";
import { apiRequest } from "@/lib/queryClient";

interface TriageView {
  verdict: string;
  label: string;
  nextStep: string;
  codes: string[];
  mixed: boolean;
  recorded: boolean;
  setByBiller: boolean;
  note: string | null;
}

interface TriageResponse {
  claimId: number;
  claimStatus: string | null;
  triage: TriageView | null;
  choices: Array<{ verdict: string; label: string }>;
}

/**
 * The denial triage verdict for a denied claim: what the rule table (or a
 * biller) reads the denial as, and the suggested next step. Admin and
 * billing users can set a different verdict with a reason. It is a
 * suggestion; nothing here sends anything to the payer.
 */
export default function DenialTriageCard({ claimId, claimStatus }: { claimId: number; claimStatus: string | null | undefined }) {
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [verdict, setVerdict] = useState<string>("");
  const [note, setNote] = useState("");

  const role = (user as any)?.role;
  const canChange = role === "admin" || role === "billing";

  const { data } = useQuery<TriageResponse>({
    queryKey: [`/api/claims/${claimId}/triage`],
    enabled: !!claimId && claimStatus === "denied",
    retry: false,
  });

  const save = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/triage`, { verdict, note: note.trim() });
      return response.json();
    },
    onSuccess: (result: any) => {
      toast({ title: "Verdict updated", description: result?.message });
      setEditing(false);
      setVerdict("");
      setNote("");
      queryClient.invalidateQueries({ queryKey: [`/api/claims/${claimId}/triage`] });
      queryClient.invalidateQueries({ queryKey: [`/api/claims/${claimId}/events`] });
      queryClient.invalidateQueries({ queryKey: ["/api/revenue-at-risk/summary"] });
    },
    onError: (error: unknown) => {
      toast({ title: "Could not update the verdict", description: apiErrorMessage(error, "The verdict was not changed."), variant: "destructive" });
    },
  });

  const triage = data?.triage;
  if (claimStatus !== "denied" || !triage) return null;

  const choices = (data?.choices ?? []).filter((c) => c.verdict !== triage.verdict || !triage.setByBiller);
  const canSave = !!verdict && note.trim().length >= 3 && !save.isPending;

  return (
    <div className="border rounded-lg p-3 bg-slate-50 dark:bg-slate-900/30 text-sm" data-testid="denial-triage-card">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-slate-700 dark:text-slate-200">Denial triage</span>
        <Badge variant="secondary" data-testid="denial-triage-verdict">{triage.label}</Badge>
        {triage.codes.length > 0 && (
          <span className="text-xs text-slate-500" data-testid="denial-triage-codes">{triage.codes.join(", ")}</span>
        )}
        <span className="text-xs text-slate-500" data-testid="denial-triage-source">
          {triage.setByBiller ? "Set by a biller" : "Suggested by the rule table"}
        </span>
      </div>
      <p className="mt-2 text-slate-700 dark:text-slate-200" data-testid="denial-triage-next-step">
        <span className="font-medium">Suggested next step:</span> {triage.nextStep}
      </p>
      {triage.setByBiller && triage.note && (
        <p className="mt-1 text-xs text-slate-600 dark:text-slate-300" data-testid="denial-triage-note">Reason given: {triage.note}</p>
      )}
      <p className="mt-1 text-xs text-slate-500">
        This is a suggestion read from the payer's reason codes. You decide how to handle the denial.
      </p>

      {canChange && !editing && (
        <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => setEditing(true)} data-testid="denial-triage-change">
          Change verdict
        </Button>
      )}

      {canChange && editing && (
        <div className="mt-3 space-y-2 border-t pt-3" data-testid="denial-triage-form">
          <Label className="text-xs">Read this denial as</Label>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Verdict">
            {choices.map((choice) => (
              <Button
                key={choice.verdict}
                type="button"
                size="sm"
                variant={verdict === choice.verdict ? "default" : "outline"}
                aria-pressed={verdict === choice.verdict}
                onClick={() => setVerdict(choice.verdict)}
                data-testid={`denial-triage-choice-${choice.verdict}`}
              >
                {choice.label}
              </Button>
            ))}
          </div>
          <Label htmlFor={`denial-triage-note-${claimId}`} className="text-xs">Reason (required)</Label>
          <Textarea
            id={`denial-triage-note-${claimId}`}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            rows={2}
            placeholder="Why you read this denial differently"
            data-testid="denial-triage-note-input"
          />
          <p className="text-xs text-slate-500">
            The verdict and your reason go on the claim timeline and the work-queue task. Nothing is sent to the payer.
          </p>
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={!canSave} onClick={() => save.mutate()} data-testid="denial-triage-save">
              {save.isPending ? "Saving…" : "Save verdict"}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => { setEditing(false); setVerdict(""); setNote(""); }}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
