import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAuth } from "@/hooks/useAuth";
import { formatDateOnly } from "@/lib/dateOnly";
import PageLayout from "@/components/PageLayout";
import { CircleCheck, CircleX, DollarSign, Hourglass } from "lucide-react";

interface CountAmount {
  count: number;
  amount: number;
}

export interface OutcomeBucket {
  key: string;
  label: string;
  disputed: CountAmount;
  notSent: CountAmount;
  withPayer: CountAmount;
  answerOverdue: CountAmount;
  won: CountAmount;
  partial: CountAmount;
  lost: CountAmount;
  resolved: CountAmount;
  recovered: number;
  notRecovered: number;
  winRate: number | null;
  recoveryRate: number | null;
  avgDaysToAnswer: number | null;
}

export interface DisputeOutcomesResponse {
  period: "90d" | "12m" | "all";
  from: string | null;
  to: string;
  generatedOn: string;
  totals: OutcomeBucket;
  appealsFiled: number;
  claimsEscalated: number;
  byPayer: OutcomeBucket[];
  byReason: OutcomeBucket[];
}

type Period = DisputeOutcomesResponse["period"];

const PERIODS: Array<{ value: Period; label: string }> = [
  { value: "90d", label: "Last 90 days" },
  { value: "12m", label: "Last 12 months" },
  { value: "all", label: "All time" },
];

const money = (n: number) =>
  `$${(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const percent = (n: number | null) => (n == null ? "—" : `${n}%`);
const claimsWord = (n: number) => `${n} ${n === 1 ? "claim" : "claims"}`;

function BreakdownTable({ rows, heading, testId }: { rows: OutcomeBucket[]; heading: string; testId: string }) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table data-testid={testId}>
        <TableHeader>
          <TableRow>
            <TableHead className="min-w-[160px]">{heading}</TableHead>
            <TableHead className="text-right">Disputed</TableHead>
            <TableHead className="text-right">Not yet sent</TableHead>
            <TableHead className="text-right">With the payer</TableHead>
            <TableHead className="text-right">Won</TableHead>
            <TableHead className="text-right">Partly paid</TableHead>
            <TableHead className="text-right">Lost</TableHead>
            <TableHead className="text-right">Recovered</TableHead>
            <TableHead className="text-right">Not recovered</TableHead>
            <TableHead className="text-right">Recovered of resolved</TableHead>
            <TableHead className="text-right">Days to answer</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.key} data-testid={`${testId}-row-${row.key}`}>
              <TableCell className="font-medium">{row.label}</TableCell>
              <TableCell className="text-right">
                {money(row.disputed.amount)}
                <div className="text-xs text-muted-foreground">{claimsWord(row.disputed.count)}</div>
              </TableCell>
              <TableCell className="text-right">{row.notSent.count || "—"}</TableCell>
              <TableCell className="text-right">
                {row.withPayer.count || "—"}
                {row.answerOverdue.count > 0 && (
                  <div className="text-xs text-amber-700">{row.answerOverdue.count} over 30 days</div>
                )}
              </TableCell>
              <TableCell className="text-right">{row.won.count || "—"}</TableCell>
              <TableCell className="text-right">{row.partial.count || "—"}</TableCell>
              <TableCell className="text-right">{row.lost.count || "—"}</TableCell>
              <TableCell className="text-right">{row.resolved.count ? money(row.recovered) : "—"}</TableCell>
              <TableCell className="text-right">{row.resolved.count ? money(row.notRecovered) : "—"}</TableCell>
              <TableCell className="text-right">{percent(row.recoveryRate)}</TableCell>
              <TableCell className="text-right">{row.avgDaysToAnswer ?? "—"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export default function DisputeOutcomes() {
  const { isAuthenticated } = useAuth();
  const [period, setPeriod] = useState<Period>("12m");

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: [`/api/disputes/outcomes?period=${period}`],
    enabled: isAuthenticated,
  }) as {
    data: DisputeOutcomesResponse | undefined;
    isLoading: boolean;
    isError: boolean;
    refetch: () => void;
  };

  const t = data?.totals;

  return (
    <PageLayout
      title="Dispute outcomes"
      description="What was disputed with payers, what came back, what is still out and what was lost."
      backTo={{ href: "/disputes", label: "Back to open disputes" }}
      isLoading={isLoading || (!isError && !data)}
      isError={isError}
      errorMessage="Failed to load dispute outcomes"
      onRetry={refetch}
    >
      {data && t && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center gap-2">
            {PERIODS.map((p) => (
              <Button
                key={p.value}
                size="sm"
                variant={period === p.value ? "default" : "outline"}
                aria-pressed={period === p.value}
                onClick={() => setPeriod(p.value)}
                data-testid={`outcomes-period-${p.value}`}
              >
                {p.label}
              </Button>
            ))}
            <span className="text-xs text-muted-foreground" data-testid="outcomes-range">
              {data.from ? `Claims first appealed ${formatDateOnly(data.from)} to ${formatDateOnly(data.to)}` : `Every claim appealed, to ${formatDateOnly(data.to)}`}
            </span>
          </div>

          {t.disputed.count === 0 ? (
            <Card>
              <CardContent className="py-10 text-center text-muted-foreground" data-testid="outcomes-empty">
                No claims were appealed in this period.
              </CardContent>
            </Card>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                <Card>
                  <CardHeader className="pb-2">
                    <CardDescription className="flex items-center gap-1.5">
                      <DollarSign className="h-4 w-4" /> Disputed
                    </CardDescription>
                    <CardTitle className="text-2xl" data-testid="outcomes-disputed">{money(t.disputed.amount)}</CardTitle>
                  </CardHeader>
                  <CardContent className="text-xs text-muted-foreground" data-testid="outcomes-disputed-detail">
                    {claimsWord(t.disputed.count)}
                    {data.claimsEscalated > 0 && ` · ${data.claimsEscalated} appealed more than once`}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardDescription className="flex items-center gap-1.5">
                      <CircleCheck className="h-4 w-4" /> Recovered
                    </CardDescription>
                    <CardTitle className="text-2xl text-emerald-700" data-testid="outcomes-recovered">{money(t.recovered)}</CardTitle>
                  </CardHeader>
                  <CardContent className="text-xs text-muted-foreground" data-testid="outcomes-recovered-detail">
                    {t.resolved.count === 0
                      ? "No outcome recorded yet"
                      : `${percent(t.recoveryRate)} of the ${money(t.resolved.amount)} resolved · ${t.won.count} won, ${t.partial.count} partly paid`}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardDescription className="flex items-center gap-1.5">
                      <Hourglass className="h-4 w-4" /> Still out
                    </CardDescription>
                    <CardTitle className="text-2xl" data-testid="outcomes-pending">{money(t.withPayer.amount + t.notSent.amount)}</CardTitle>
                  </CardHeader>
                  <CardContent className="text-xs text-muted-foreground" data-testid="outcomes-pending-detail">
                    {t.withPayer.count} with the payer ({money(t.withPayer.amount)}) · {t.notSent.count} not yet sent ({money(t.notSent.amount)})
                    {t.answerOverdue.count > 0 && (
                      <div className="mt-1 text-amber-700" data-testid="outcomes-overdue">
                        {t.answerOverdue.count} sent more than 30 days ago with no outcome recorded
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardDescription className="flex items-center gap-1.5">
                      <CircleX className="h-4 w-4" /> Not recovered
                    </CardDescription>
                    <CardTitle className="text-2xl" data-testid="outcomes-lost">{money(t.notRecovered)}</CardTitle>
                  </CardHeader>
                  <CardContent className="text-xs text-muted-foreground" data-testid="outcomes-lost-detail">
                    {t.resolved.count === 0
                      ? "No outcome recorded yet"
                      : `${t.lost.count} lost${t.avgDaysToAnswer != null ? ` · payers answered in ${t.avgDaysToAnswer} days on average` : ""}`}
                  </CardContent>
                </Card>
              </div>

              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">By payer</CardTitle>
                  <CardDescription>Largest amount disputed first.</CardDescription>
                </CardHeader>
                <CardContent>
                  <BreakdownTable rows={data.byPayer} heading="Payer" testId="outcomes-by-payer" />
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">By denial reason</CardTitle>
                  <CardDescription>The reason each claim was first appealed for.</CardDescription>
                </CardHeader>
                <CardContent>
                  <BreakdownTable rows={data.byReason} heading="Reason" testId="outcomes-by-reason" />
                </CardContent>
              </Card>

              <p className="text-xs text-muted-foreground" data-testid="outcomes-how-counted">
                Counted per claim from what each appeal records: the amount under appeal, whether it was sent, the outcome entered and the amount the
                payer then paid. A claim appealed more than once is counted once, in the state of its latest appeal. Underpayments and takebacks have
                no recorded outcome yet and are not included.
              </p>
            </>
          )}
        </div>
      )}
    </PageLayout>
  );
}
