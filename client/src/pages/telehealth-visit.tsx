import { useState } from "react";
import { useParams, Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { apiRequest } from "@/lib/queryClient";
import { Video, Loader2, AlertTriangle } from "lucide-react";
import ZoomVisit from "@/components/telehealth/ZoomVisit";

interface HostToken {
  token: string;
  sessionName: string;
  sessionId: number;
  userName: string;
  testDataOnly: boolean;
}

/**
 * Therapist's visit page. Starting the visit asks the server for a host token
 * (only the appointment's therapist or an admin gets one); the family cannot
 * get in until this succeeds.
 */
export default function TelehealthVisitPage() {
  const { appointmentId } = useParams<{ appointmentId: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [visit, setVisit] = useState<HostToken | null>(null);
  const [ended, setEnded] = useState(false);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest("POST", `/api/telehealth/appointments/${appointmentId}/zoom-token`);
      setVisit(await res.json());
    } catch (e: any) {
      // throwIfResNotOk puts the server's message in the error text.
      setError(e?.message?.replace(/^\d+:\s*/, "") || "Could not start the visit.");
    } finally {
      setBusy(false);
    }
  };

  const onClosed = async () => {
    const sessionId = visit?.sessionId;
    setVisit(null);
    setEnded(true);
    if (sessionId) {
      try {
        await apiRequest("POST", `/api/telehealth/sessions/${sessionId}/end`);
      } catch {
        /* the visit is over either way */
      }
    }
  };

  if (visit) {
    return (
      <div className="space-y-2 p-2">
        {visit.testDataOnly && <TestDataBanner />}
        <ZoomVisit token={visit.token} sessionName={visit.sessionName} userName={visit.userName} onClosed={onClosed} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-lg p-4">
      <Card>
        <CardHeader className="text-center">
          <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-primary/10">
            <Video className="h-7 w-7 text-primary" />
          </div>
          <CardTitle>{ended ? "Visit ended" : "Video visit"}</CardTitle>
          <CardDescription>
            {ended
              ? "You have left the visit. Remember to document it and bill it as telehealth."
              : "The family waits until you start. The visit is not recorded."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && (
            <p role="alert" className="rounded-md bg-red-50 p-3 text-sm text-red-700">
              {error}
            </p>
          )}
          {!ended && (
            <Button className="w-full" size="lg" onClick={start} disabled={busy}>
              {busy ? <Loader2 className="mr-2 h-5 w-5 animate-spin" /> : <Video className="mr-2 h-5 w-5" />}
              Start visit
            </Button>
          )}
          <Link href="/calendar" className="block text-center text-sm text-muted-foreground underline">
            Back to calendar
          </Link>
        </CardContent>
      </Card>
    </div>
  );
}

function TestDataBanner() {
  return (
    <div className="flex items-center gap-2 rounded-md bg-amber-50 p-2 text-sm text-amber-900">
      <AlertTriangle className="h-4 w-4" />
      Test data only: no business associate agreement is in place with the video provider yet.
    </div>
  );
}
