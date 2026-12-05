import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAuth } from "@/hooks/useAuth";
import { formatDateOnly } from "@/lib/dateOnly";
import PageLayout from "@/components/PageLayout";
import { CalendarClock, CircleAlert, DollarSign, Hourglass } from "lucide-react";

type DisputeKind = "denial" | "underpayment" | "takeback";

export interface DisputeItem {
  id: string;
  kind: DisputeKind;
  followUpId: number;
  followUpType: string;
  claimId: number;
  claimNumber: string | null;
  claimStatus: string | null;
  patientName: string | null;
  payerName: string | null;
  amount: number;
  amountBasis: "billed" | "appealed" | "underpaid" | "taken_back";
  verdict: { verdict: string; label: string; codes: string[]; setByBiller: boolean } | null;
  likelyNotDispute: boolean;
  nextStep: string;
  appeal: {
    id: number;
    status: string;
    level: string;
    readinessIssueCount: number;
    sent?: { method: string | null; sentDate: string; confirmationNumber: string | null; followUpBy: string; followUpDue: boolean } | null;
  } | null;
  deadline: string | null;
  deadlineBasis: string | null;
  deadlineEstimated: boolean;
  daysToDeadline: number | null;
  deadlinePassed: boolean;
  taskDueDate: string | null;
  taskOverdue: boolean;
  priority: string;
  snoozedUntil: string | null;
}

export interface DisputeQueueResponse {
  generatedOn: string;
  summary: {
    total: number;
    totalAmount: number;
    byKind: Record<DisputeKind, { count: number; amount: number }>;
    likelyNotDispute: { count: number; amount: number };
    deadlinePassed: number;
    deadlineSoon: number;
    noDeadline: number;
    draftsNotReady: number;
  };
  items: DisputeItem[];
}

const KIND_LABEL: Record<DisputeKind, string> = {
  denial: "Denial",
  underpayment: "Underpayment",
  takeback: "Takeback",
};

const AMOUNT_BASIS_LABEL: Record<DisputeItem["amountBasis"], string> = {
  billed: "billed",
  appealed: "under appeal",
  underpaid: "underpaid",
  taken_back: "taken back",
};

type KindFilter = "all" | DisputeKind;
const FILTERS: KindFilter[] = ["all", "denial", "underpayment", "takeback"];

const money = (n: number) =>
  `$${(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "in 41 days", "tomorrow", "today", "4 days ago". */
export function describeDaysToDeadline(days: number): string {
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

function DeadlineCell({ item }: { item: DisputeItem }) {
  if (item.deadline) {
    const tone = item.deadlinePassed
      ? "text-red-600"
      : (item.daysToDeadline ?? 99) <= 14
        ? "text-amber-600"
        : "";
    return (
      <div data-testid={`dispute-deadline-${item.followUpId}`}>
        <div className={`font-medium ${tone}`}>
          {formatDateOnly(item.deadline)}
          {item.deadlineEstimated && (
            <Badge variant="outline" className="ml-2 text-[10px]">
              estimate
            </Badge>
          )}
        </div>
        <div className={`text-xs ${tone || "text-muted-foreground"}`}>
          {item.deadlinePassed ? "Passed " : "Due "}
          {describeDaysToDeadline(item.daysToDeadline ?? 0)}
        </div>
        {item.deadlineBasis && <div className="text-xs text-muted-foreground">{item.deadlineBasis}</div>}
      </div>
    );
  }
  const waitingOnPayer = item.appeal != null && item.appeal.status !== "draft" && item.appeal.status !== "ready";
  return (
    <div data-testid={`dispute-deadline-${item.followUpId}`}>
      <div className="text-muted-foreground">
        {waitingOnPayer ? "With the payer" : "No filing deadline on record"}
      </div>
      {item.taskDueDate && (
        <div className={`text-xs ${item.taskOverdue ? "text-red-600" : "text-muted-foreground"}`}>
          Task day {formatDateOnly(item.taskDueDate)}
          {item.taskOverdue ? " (passed)" : ""}
        </div>
      )}
    </div>
  );
}

function DisputeRows({ items }: { items: DisputeItem[] }) {
  return (
    <div className="overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Type</TableHead>
            <TableHead>Claim</TableHead>
            <TableHead>Payer</TableHead>
            <TableHead>Verdict</TableHead>
            <TableHead className="text-right">Amount</TableHead>
            <TableHead>Filing deadline</TableHead>
            <TableHead>Next step</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((item) => (
            <TableRow key={item.id} data-testid={`dispute-row-${item.followUpId}`}>
              <TableCell>
                <Badge variant={item.kind === "takeback" ? "destructive" : "secondary"}>{KIND_LABEL[item.kind]}</Badge>
                {item.snoozedUntil && (
                  <div className="text-xs text-muted-foreground mt-1">
                    Snoozed to {formatDateOnly(item.snoozedUntil)}
                  </div>
                )}
              </TableCell>
              <TableCell>
                <Link
                  href={`/claims?claimId=${item.claimId}`}
                  className="font-medium text-primary hover:underline whitespace-nowrap"
                  data-testid={`dispute-claim-link-${item.followUpId}`}
                >
                  {item.claimNumber ?? `Claim ${item.claimId}`}
                </Link>
                <div className="text-xs text-muted-foreground whitespace-nowrap">{item.patientName ?? "Patient not on record"}</div>
              </TableCell>
              <TableCell>{item.payerName ?? <span className="text-muted-foreground">Not on record</span>}</TableCell>
              <TableCell>
                {item.verdict ? (
                  <>
                    <div>{item.verdict.label}</div>
                    <div className="text-xs text-muted-foreground">
                      {item.verdict.codes.length > 0 ? item.verdict.codes.join(", ") : "No reason code"}
                      {item.verdict.setByBiller ? " · set by a biller" : ""}
                    </div>
                  </>
                ) : (
                  <span className="text-muted-foreground">{item.kind === "underpayment" ? "—" : "Not yet triaged"}</span>
                )}
              </TableCell>
              <TableCell className="text-right">
                <div className="font-medium whitespace-nowrap">{money(item.amount)}</div>
                <div className="text-xs text-muted-foreground">{AMOUNT_BASIS_LABEL[item.amountBasis]}</div>
              </TableCell>
              <TableCell className="min-w-[9rem]">
                <DeadlineCell item={item} />
              </TableCell>
              <TableCell className="min-w-[11rem] max-w-sm text-sm">{item.nextStep}</TableCell>
              <TableCell className="text-right whitespace-nowrap">
                {item.appeal ? (
                  <Button asChild size="sm" variant="outline">
                    <Link href={`/appeals?appealId=${item.appeal.id}`} data-testid={`dispute-appeal-link-${item.followUpId}`}>
                      Open appeal
                    </Link>
                  </Button>
                ) : (
                  <Button asChild size="sm" variant="outline">
                    <Link href={`/claims?claimId=${item.claimId}`}>Open claim</Link>
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export default function Disputes() {
  const { isAuthenticated } = useAuth();
  const [filter, setFilter] = useState<KindFilter>("all");

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["/api/disputes/queue"],
    enabled: isAuthenticated,
  }) as {
    data: DisputeQueueResponse | undefined;
    isLoading: boolean;
    isError: boolean;
    refetch: () => void;
  };

  const all = data?.items ?? [];
  const inDispute = all.filter((i) => !i.likelyNotDispute);
  const toConfirm = all.filter((i) => i.likelyNotDispute);
  const shown = filter === "all" ? inDispute : inDispute.filter((i) => i.kind === filter);
  const summary = data?.summary;

  return (
    <PageLayout
      title="Disputes"
      description="What is open with payers: denials, underpayments and takebacks. Soonest filing deadline first."
      actions={
        <Button asChild variant="outline" size="sm">
          <Link href="/disputes/outcomes" data-testid="link-dispute-outcomes">Outcomes report</Link>
        </Button>
      }
      isLoading={isLoading || (!isError && !data)}
      isError={isError}
      errorMessage="Failed to load the dispute queue"
      onRetry={refetch}
    >
      {data && summary && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="flex items-center gap-1.5">
                  <DollarSign className="h-4 w-4" /> In dispute
                </CardDescription>
                <CardTitle className="text-2xl" data-testid="disputes-total-amount">
                  {money(summary.totalAmount)}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground" data-testid="disputes-by-kind">
                {plural(summary.byKind.denial.count, "denial", "denials")} ·{" "}
                {plural(summary.byKind.underpayment.count, "underpayment", "underpayments")} ·{" "}
                {plural(summary.byKind.takeback.count, "takeback", "takebacks")}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="flex items-center gap-1.5">
                  <CircleAlert className="h-4 w-4" /> Deadline passed
                </CardDescription>
                <CardTitle
                  className={`text-2xl ${summary.deadlinePassed > 0 ? "text-red-600" : ""}`}
                  data-testid="disputes-deadline-passed"
                >
                  {summary.deadlinePassed}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                Appeals not yet sent, past the payer's filing deadline
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="flex items-center gap-1.5">
                  <CalendarClock className="h-4 w-4" /> Due within 14 days
                </CardDescription>
                <CardTitle
                  className={`text-2xl ${summary.deadlineSoon > 0 ? "text-amber-600" : ""}`}
                  data-testid="disputes-deadline-soon"
                >
                  {summary.deadlineSoon}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground" data-testid="disputes-drafts-not-ready">
                {plural(summary.draftsNotReady, "appeal draft", "appeal drafts")} not yet ready to send
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardDescription className="flex items-center gap-1.5">
                  <Hourglass className="h-4 w-4" /> No appeal yet
                </CardDescription>
                <CardTitle className="text-2xl" data-testid="disputes-no-deadline">
                  {summary.noDeadline}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                Denials with no filing deadline on record. One is recorded when the appeal is created
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <div>
                  <CardTitle className="text-base md:text-lg">Open disputes</CardTitle>
                  <CardDescription className="text-xs md:text-sm">
                    {plural(shown.length, "item", "items")}, soonest filing deadline first
                  </CardDescription>
                </div>
                <div className="flex flex-wrap gap-1" role="tablist" aria-label="Dispute type">
                  {FILTERS.map((f) => (
                    <Button
                      key={f}
                      size="sm"
                      variant={filter === f ? "default" : "outline"}
                      role="tab"
                      aria-selected={filter === f}
                      onClick={() => setFilter(f)}
                      data-testid={`dispute-filter-${f}`}
                    >
                      {f === "all"
                        ? `All (${inDispute.length})`
                        : `${KIND_LABEL[f]}s (${summary.byKind[f].count})`}
                    </Button>
                  ))}
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {shown.length === 0 ? (
                <p className="text-sm text-muted-foreground py-6 text-center" data-testid="disputes-empty">
                  {filter === "all"
                    ? "Nothing is open with a payer."
                    : `No ${KIND_LABEL[filter].toLowerCase()}s are open.`}
                </p>
              ) : (
                <DisputeRows items={shown} />
              )}
            </CardContent>
          </Card>

          {toConfirm.length > 0 && (
            <Card data-testid="disputes-to-confirm">
              <CardHeader>
                <CardTitle className="text-base md:text-lg">To confirm and close</CardTitle>
                <CardDescription className="text-xs md:text-sm">
                  {plural(toConfirm.length, "denial", "denials")} ({money(summary.likelyNotDispute.amount)}) where the
                  reason code points to a duplicate, the patient's share or a contractual adjustment. Confirm each one,
                  then close its task. These are not counted in the dispute total above.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <DisputeRows items={toConfirm} />
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </PageLayout>
  );
}
