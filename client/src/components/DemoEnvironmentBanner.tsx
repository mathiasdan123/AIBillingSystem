import { useEffect, useRef } from "react";
import { useDemoEnvironment } from "@/hooks/useDemoEnvironment";

export const DEMO_BANNER_TEXT =
  "Demo environment. Sample data only. Do not enter real patient information. Data resets nightly at 3:00 AM Eastern, and everyone is signed out.";

/** Height of the banner, for elements pinned to the top of the window. Unset (0) outside the demo environment. */
export const DEMO_BANNER_HEIGHT_VAR = "--demo-banner-h";

/**
 * Shown on every page of the demo environment, signed in or not. Renders
 * nothing anywhere else.
 */
export default function DemoEnvironmentBanner() {
  const demo = useDemoEnvironment();
  const ref = useRef<HTMLDivElement>(null);

  // Tell pinned headers and sidebars how much room the banner takes.
  useEffect(() => {
    const root = document.documentElement;
    const element = ref.current;
    if (!demo || !element) {
      root.style.removeProperty(DEMO_BANNER_HEIGHT_VAR);
      return;
    }
    const apply = () => root.style.setProperty(DEMO_BANNER_HEIGHT_VAR, `${element.offsetHeight}px`);
    apply();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(apply);
    observer?.observe(element);
    window.addEventListener("resize", apply);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", apply);
      root.style.removeProperty(DEMO_BANNER_HEIGHT_VAR);
    };
  }, [demo]);

  if (!demo) return null;

  return (
    <div
      ref={ref}
      role="status"
      aria-label="Demo environment notice"
      data-testid="demo-environment-banner"
      className="sticky top-0 z-[60] w-full bg-amber-300 px-3 py-1.5 text-center text-xs font-semibold text-black sm:text-sm"
    >
      {DEMO_BANNER_TEXT}
    </div>
  );
}
