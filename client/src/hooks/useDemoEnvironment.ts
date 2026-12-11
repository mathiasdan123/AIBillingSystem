import { useEffect, useState } from "react";
import { isDemoPage } from "@/lib/appEnvironment";

/**
 * Whether this page is being served by the demo environment.
 *
 * Decided at run time, never at build time: the same client build is served
 * by both environments. The first answer is the marker the server puts in
 * the page shell (available immediately); the server's own answer from
 * /api/release then confirms or corrects it. /api/release touches no
 * database, so asking is cheap.
 *
 * If the request fails, the marker's answer stands.
 */
export function useDemoEnvironment(): boolean {
  const [demo, setDemo] = useState<boolean>(() => isDemoPage());

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/release", { credentials: "include", cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && typeof data?.demo === "boolean") setDemo(data.demo);
      } catch {
        // Keep the page marker's answer.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return demo;
}
