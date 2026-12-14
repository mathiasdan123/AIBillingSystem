import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

interface ZoomVisitProps {
  token: string;
  sessionName: string;
  userName: string;
  /** Called once when the person leaves or the visit ends. */
  onClosed: () => void;
}

/**
 * Zoom Video SDK UI toolkit (1.x, imperative; 2.x needs React 19) in a div.
 * Loaded on demand so the SDK stays out of the main bundle.
 *
 * The feature list is an allow-list and deliberately leaves out `recording`
 * (and `share`). The server token carries no cloud-recording claims either.
 */
export default function ZoomVisit({ token, sessionName, userName, onClosed }: ZoomVisitProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "joined" | "error">("loading");
  const closedRef = useRef(onClosed);
  closedRef.current = onClosed;

  useEffect(() => {
    let cancelled = false;
    let toolkit: any;
    const container = containerRef.current;
    const handleClosed = () => closedRef.current();
    const handleJoined = () => setState("joined");

    (async () => {
      try {
        const mod: any = await import("@zoom/videosdk-ui-toolkit");
        await import("@zoom/videosdk-ui-toolkit/dist/videosdk-ui-toolkit.css");
        if (cancelled || !container) return;
        toolkit = mod.default ?? mod;
        toolkit.onSessionJoined(handleJoined);
        toolkit.onSessionClosed(handleClosed);
        toolkit.joinSession(container, {
          videoSDKJWT: token,
          sessionName,
          userName,
          features: ["video", "audio", "chat", "users", "settings"],
        });
      } catch {
        if (!cancelled) setState("error");
      }
    })();

    return () => {
      cancelled = true;
      try {
        toolkit?.offSessionJoined?.(handleJoined);
        toolkit?.offSessionClosed?.(handleClosed);
        if (container) toolkit?.closeSession?.(container);
      } catch {
        /* already closed */
      }
    };
  }, [token, sessionName, userName]);

  return (
    <div className="relative w-full" style={{ minHeight: "70vh" }}>
      {state === "loading" && (
        <div className="absolute inset-0 flex items-center justify-center text-muted-foreground">
          <Loader2 className="h-6 w-6 animate-spin mr-2" /> Connecting to your video visit…
        </div>
      )}
      {state === "error" && (
        <p className="p-6 text-center text-destructive">
          The video could not start in this browser. Check your connection and try again.
        </p>
      )}
      <div ref={containerRef} data-testid="zoom-visit" className="w-full" />
    </div>
  );
}
