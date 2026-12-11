/**
 * The demo banner: shown whenever the server says this is the demo
 * environment, and never otherwise. The answer comes from the server at run
 * time (the page marker and /api/release), not from the build.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { readFileSync } from "fs";
import path from "path";
import DemoEnvironmentBanner, { DEMO_BANNER_TEXT, DEMO_BANNER_HEIGHT_VAR } from "@/components/DemoEnvironmentBanner";

const EXACT_TEXT =
  "Demo environment. Sample data only. Do not enter real patient information. Data resets nightly at 3:00 AM Eastern, and everyone is signed out.";

function markPage(demo: boolean) {
  document.head.querySelectorAll('meta[name="app-environment"]').forEach((node) => node.remove());
  if (demo) {
    const meta = document.createElement("meta");
    meta.setAttribute("name", "app-environment");
    meta.setAttribute("content", "demo");
    document.head.appendChild(meta);
  }
}
function serverSays(body: unknown, ok = true) {
  const fetchMock = vi.fn(async () => ({ ok, json: async () => body }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const banner = () => screen.queryByTestId("demo-environment-banner");

beforeEach(() => markPage(false));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  markPage(false);
});

describe("demo banner", () => {
  it("has exactly the approved wording", () => {
    expect(DEMO_BANNER_TEXT).toBe(EXACT_TEXT);
  });

  it("demo: shown immediately from the page marker, and still shown once the server confirms", async () => {
    markPage(true);
    const fetchMock = serverSays({ release: "abc", demo: true });
    render(<DemoEnvironmentBanner />);
    expect(banner()).not.toBeNull(); // before any response
    expect(banner()!.textContent).toBe(EXACT_TEXT);
    expect(banner()!.getAttribute("role")).toBe("status");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/release", expect.objectContaining({ cache: "no-store" })));
    expect(banner()).not.toBeNull();
  });

  it("demo: shown from the server's answer alone, even if the page had no marker", async () => {
    serverSays({ release: "abc", demo: true });
    render(<DemoEnvironmentBanner />);
    expect(banner()).toBeNull();
    await waitFor(() => expect(banner()).not.toBeNull());
    expect(banner()!.textContent).toBe(EXACT_TEXT);
  });

  it("production: never shown (no marker, server says not demo)", async () => {
    const fetchMock = serverSays({ release: "abc", demo: false });
    render(<DemoEnvironmentBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(banner()).toBeNull();
    expect(document.documentElement.style.getPropertyValue(DEMO_BANNER_HEIGHT_VAR)).toBe("");
  });

  it.each([
    ["an older server that sends no flag", { release: "abc" }],
    ["a non-boolean flag", { release: "abc", demo: "true" }],
    ["an empty answer", null],
  ])("production: not shown for %s", async (_label, body) => {
    const fetchMock = serverSays(body);
    render(<DemoEnvironmentBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(banner()).toBeNull();
  });

  it("the server's answer wins over a stale marker", async () => {
    markPage(true);
    serverSays({ release: "abc", demo: false });
    render(<DemoEnvironmentBanner />);
    await waitFor(() => expect(banner()).toBeNull());
  });

  it("demo: if the request fails, the page marker's answer stands", async () => {
    markPage(true);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    render(<DemoEnvironmentBanner />);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(banner()).not.toBeNull();

    cleanup();
    serverSays({}, false); // 503 and the like
    render(<DemoEnvironmentBanner />);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(banner()).not.toBeNull();
  });

  it("demo: tells pinned headers how much room it takes, and takes it back when it goes", async () => {
    markPage(true);
    serverSays({ demo: true });
    const view = render(<DemoEnvironmentBanner />);
    await waitFor(() => expect(document.documentElement.style.getPropertyValue(DEMO_BANNER_HEIGHT_VAR)).toMatch(/^\d+px$/));
    view.unmount();
    expect(document.documentElement.style.getPropertyValue(DEMO_BANNER_HEIGHT_VAR)).toBe("");
  });
});

describe("where it is mounted", () => {
  const read = (file: string) => readFileSync(path.resolve(__dirname, "..", file), "utf8");

  it("at the root of the app, outside the router, so signed-out and signed-in pages both carry it", () => {
    const app = read("App.tsx");
    const root = app.slice(app.indexOf("function App()"));
    expect(root).toMatch(/<DemoEnvironmentBanner \/>\s*<Router \/>/);
    expect(app.match(/<DemoEnvironmentBanner \/>/g)).toHaveLength(1);
  });

  it("nothing about it is decided at build time", () => {
    for (const file of ["components/DemoEnvironmentBanner.tsx", "hooks/useDemoEnvironment.ts", "lib/appEnvironment.ts"]) {
      expect(read(file), file).not.toMatch(/import\.meta\.env|process\.env/);
    }
  });

  it("headers pinned to the top of the window sit below it; with no banner the offset is zero", () => {
    const offset = "top-[var(--demo-banner-h,0px)]";
    expect(read("components/SimpleNavigation.tsx").split(offset).length - 1).toBe(2);
    for (const file of ["pages/landing.tsx", "pages/pricing.tsx", "pages/patient-portal/index.tsx"]) {
      expect(read(file), file).toContain(offset);
    }
  });
});
