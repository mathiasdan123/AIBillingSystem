import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/hooks/useAuth";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage } from "@/lib/apiError";
import { apiRequest } from "@/lib/queryClient";

interface OptionState {
  claimId: number;
  eligible: boolean;
  adjustmentAmount: string;
  billedAmount: string;
  remainingAmount: string;
  warning: string;
}

/**
 * Opt-in, off by default: bill the patient part of a contractual adjustment
 * (CO-45) on a claim the payer processed. Nothing is billed unless the box is
 * ticked, an amount is entered, the warning is confirmed and a reason given.
 * Admin and billing only; it appears only when the claim has a CO-45
 * adjustment to bill from.
 */
export default function ContractualBillOption({ claimId, claimStatus }: { claimId: number; claimStatus: string | null | undefined }) {
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [note, setNote] = useState("");

  const role = (user as any)?.role;
  const canBill = role === "admin" || role === "billing";

  const { data } = useQuery<OptionState>({
    queryKey: [`/api/claims/${claimId}/contractual-bill`],
    enabled: !!claimId && canBill && (claimStatus === "paid" || claimStatus === "partial"),
    retry: false,
  });

  const reset = () => { setOpen(false); setAmount(""); setConfirmed(false); setNote(""); };

  const bill = useMutation({
    mutationFn: async () => {
      const response = await apiRequest("POST", `/api/claims/${claimId}/contractual-bill`, {
        amount: Number(amount),
        acknowledgeWarning: true,
        note: note.trim(),
      });
      return response.json();
    },
    onSuccess: (result: any) => {
      toast({ title: "Patient billed", description: result?.message });
      reset();
      queryClient.invalidateQueries({ queryKey: [`/api/claims/${claimId}/contractual-bill`] });
      queryClient.invalidateQueries({ queryKey: [`/api/claims/${claimId}/events`] });
    },
    onError: (error: unknown) => {
      toast({ title: "Could not bill the patient", description: apiErrorMessage(error, "Nothing was billed."), variant: "destructive" });
    },
  });

  if (!canBill || !data?.eligible) return null;

  const remaining = Number(data.remainingAmount);
  const value = Number(amount);
  const valid = Number.isFinite(value) && value > 0 && value <= remaining;
  const canSubmit = valid && confirmed && note.trim().length >= 3 && !bill.isPending;

  return (
    <div className="border rounded-lg p-3 text-sm" data-testid="contractual-bill-option">
      <div className="flex items-center gap-2">
        <Checkbox
          id={`contractual-bill-toggle-${claimId}`}
          checked={open}
          onCheckedChange={(v) => (v === true ? setOpen(true) : reset())}
          data-testid="contractual-bill-toggle"
        />
        <Label htmlFor={`contractual-bill-toggle-${claimId}`} className="font-medium">
          Bill the patient part of the contractual adjustment (CO-45)
        </Label>
      </div>
      <p className="mt-1 text-xs text-slate-500">
        Off by default. The payer's adjustment is {data.adjustmentAmount}; {data.billedAmount} billed so far, {data.remainingAmount} available.
      </p>

      {open && (
        <div className="mt-3 space-y-2" data-testid="contractual-bill-form">
          <div role="alert" className="rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900" data-testid="contractual-bill-warning">
            {data.warning}
          </div>
          <Label htmlFor={`contractual-bill-amount-${claimId}`} className="text-xs">Amount to bill the patient</Label>
          <Input
            id={`contractual-bill-amount-${claimId}`}
            type="number"
            min="0.01"
            step="0.01"
            max={data.remainingAmount}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            data-testid="contractual-bill-amount"
          />
          {amount !== "" && !valid && (
            <p className="text-xs text-red-600" data-testid="contractual-bill-amount-error">
              Enter an amount above zero, up to {data.remainingAmount}.
            </p>
          )}
          <Label htmlFor={`contractual-bill-note-${claimId}`} className="text-xs">Reason (required)</Label>
          <Textarea
            id={`contractual-bill-note-${claimId}`}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            rows={2}
            data-testid="contractual-bill-note"
          />
          <div className="flex items-start gap-2">
            <Checkbox id={`contractual-bill-confirm-${claimId}`} checked={confirmed} onCheckedChange={(v) => setConfirmed(v === true)} data-testid="contractual-bill-confirm" />
            <Label htmlFor={`contractual-bill-confirm-${claimId}`} className="text-xs">
              I have read the warning and confirmed this is allowed for this payer and plan.
            </Label>
          </div>
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={!canSubmit} onClick={() => bill.mutate()} data-testid="contractual-bill-submit">
              {bill.isPending ? "Billing…" : "Bill the patient"}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={reset}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}
