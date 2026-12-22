import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { apiRequest } from '@/lib/queryClient';
import { AlertTriangle, CheckCircle2, Clock, PhoneCall } from 'lucide-react';
import { RequestDialog } from '@/components/PriorAuthRequestsSection';
import { followUpLabel, type PriorAuthRequestView } from '@/lib/priorAuth';

/**
 * Dashboard widget: authorization requests that were sent to a payer and
 * have not been decided, most overdue first. Opening one lets the biller
 * record the follow-up or the decision without leaving the dashboard.
 */

const BASE = '/api/prior-auth-requests';
const MAX_VISIBLE = 6;

export default function PriorAuthFollowUpWidget() {
  const [openId, setOpenId] = useState<number | null>(null);
  const { data: queueData, isLoading, isError } = useQuery<PriorAuthRequestView[]>({
    queryKey: [BASE, 'queue'],
    queryFn: async () => (await apiRequest('GET', `${BASE}/queue`)).json(),
  });
  // Anything that is not a list (an error body, for one) is shown as an empty queue.
  const data = Array.isArray(queueData) ? queueData : [];

  const due = data.filter((r) => r.daysOverdue === null || r.daysOverdue >= 0);
  const visible = data.slice(0, MAX_VISIBLE);

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <CardTitle className="text-base flex items-center gap-2">
            <PhoneCall className="w-5 h-5 text-blue-600" aria-hidden="true" />
            Authorization follow-ups
          </CardTitle>
          {data.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {due.length > 0 ? <span className="text-red-600 font-medium">{due.length} due</span> : 'None due'}
              {` · ${data.length} waiting`}
            </p>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : isError ? (
          <p className="text-sm text-muted-foreground">Couldn’t load the follow-up list. Refresh to try again.</p>
        ) : data.length === 0 ? (
          <div className="flex items-start gap-2 text-sm text-muted-foreground">
            <CheckCircle2 className="w-4 h-4 text-green-600 mt-0.5 flex-shrink-0" aria-hidden="true" />
            <span>No authorization requests are waiting on a payer.</span>
          </div>
        ) : (
          <ul className="space-y-1">
            {visible.map((r) => {
              const overdue = r.daysOverdue === null || r.daysOverdue >= 0;
              return (
                <li key={r.id}>
                  <button
                    type="button"
                    className="w-full text-left p-2 rounded-md hover:bg-muted/50 flex items-start gap-2"
                    onClick={() => setOpenId(r.id)}
                    data-testid={`follow-up-row-${r.id}`}
                  >
                    {overdue ? (
                      <AlertTriangle className="w-4 h-4 text-red-600 mt-0.5 flex-shrink-0" aria-hidden="true" />
                    ) : (
                      <Clock className="w-4 h-4 text-slate-500 mt-0.5 flex-shrink-0" aria-hidden="true" />
                    )}
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-medium truncate">{r.patientName}</span>
                      <span className="block text-xs text-muted-foreground">
                        {r.payerName || 'Payer not recorded'} · <span className="font-mono">{r.cptCode}</span>
                        {r.status === 'pending_info' ? ' · payer asked for more' : ''}
                      </span>
                    </span>
                    <span className={`text-xs flex-shrink-0 ${overdue ? 'text-red-600 font-medium' : 'text-muted-foreground'}`}>
                      {followUpLabel(r.daysOverdue)}
                    </span>
                  </button>
                </li>
              );
            })}
            {data.length > MAX_VISIBLE && (
              <li className="text-xs text-muted-foreground px-2 pt-1">+{data.length - MAX_VISIBLE} more waiting</li>
            )}
          </ul>
        )}
      </CardContent>
      {openId !== null && <RequestDialog requestId={openId} onClose={() => setOpenId(null)} />}
    </Card>
  );
}
