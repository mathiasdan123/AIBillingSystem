import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ toast: vi.fn(), setLocation: vi.fn() }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('wouter', () => ({ useLocation: () => ['/', mocks.setLocation] }));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: any) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogDescription: ({ children }: any) => <p>{children}</p>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
}));

import {
  DEMO_ORIGIN, DEMO_START_URL, consumeDemoStart, isDemoHandoffEnabled, isOnDemoOrigin, openDemo,
  resetDemoStartForTests, takeDemoStartMarker,
} from '@/lib/demoHandoff';
import { AuthModal } from '@/components/AuthModal';
import Landing from '@/pages/landing';

const demoDoc = { querySelector: () => ({ getAttribute: () => 'demo' }) } as any;
const plainDoc = { querySelector: () => null } as any;
const at = (origin: string, search = '') => ({ origin, pathname: '/', search, hash: '' });
const ok = () => vi.fn().mockResolvedValue({ ok: true });

describe('handoff switch', () => {
  it('is on in this release, and no environment value can change it', () => {
    vi.stubEnv('VITE_DEMO_HANDOFF_ENABLED', 'false');
    expect(isDemoHandoffEnabled()).toBe(true);
    vi.unstubAllEnvs();
  });
});

describe('main site (production origin)', () => {
  const prod = at('https://app.therapybillai.com');

  it('flag off: nothing is called, nothing navigates, the answer is "unavailable"', async () => {
    const fetchFn = vi.fn(); const navigate = vi.fn();
    expect(await openDemo({ enabled: false, location: prod, doc: plainDoc, fetchFn, navigate })).toBe('unavailable');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('flag on: goes straight to the exact HTTPS demo origin with the plain marker, and calls nothing', async () => {
    const fetchFn = vi.fn(); const navigate = vi.fn();
    expect(await openDemo({ enabled: true, location: prod, doc: plainDoc, fetchFn, navigate })).toBe('navigated');
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(DEMO_START_URL);
    expect(DEMO_START_URL).toBe('https://demo.therapybillai.com/?demo_start=1');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('a look-alike origin is never treated as the demo, even with the demo page marker', async () => {
    for (const origin of ['http://demo.therapybillai.com', 'https://demo.therapybillai.com.attacker.example.test', 'https://demo.therapybillai.com:8443', 'https://app.therapybillai.com']) {
      expect(isOnDemoOrigin(at(origin), demoDoc)).toBe(false);
      const history = { replaceState: vi.fn() };
      expect(takeDemoStartMarker(at(origin, '?demo_start=1'), history, demoDoc)).toBe(false);
      expect(history.replaceState).not.toHaveBeenCalled();
      const fetchFn = vi.fn();
      expect(await consumeDemoStart(fetchFn as any, at(origin), demoDoc)).toBe('none');
      expect(fetchFn).not.toHaveBeenCalled();
    }
  });
});

describe('demo origin', () => {
  const demo = (search = '?demo_start=1') => at(DEMO_ORIGIN, search);
  beforeEach(() => resetDemoStartForTests());

  it('clears the marker before anything else, then signs in once: one same-origin request, no reuse', async () => {
    const order: string[] = [];
    const history = { replaceState: vi.fn(() => { order.push('strip'); }) };
    const fetchFn = vi.fn(async () => { order.push('fetch'); return { ok: true }; });
    expect(takeDemoStartMarker(demo('?demo_start=1&x=2'), history, demoDoc)).toBe(true);
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/?x=2');
    expect(await consumeDemoStart(fetchFn as any, demo(), demoDoc)).toBe('signed-in');
    expect(order).toEqual(['strip', 'fetch']);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith('/api/demo-login', expect.objectContaining({ method: 'POST', credentials: 'same-origin' }));
    expect(JSON.stringify(fetchFn.mock.calls)).not.toMatch(/https?:/);
    // Used: a second call (for example a second render) does nothing.
    expect(await consumeDemoStart(fetchFn as any, demo(), demoDoc)).toBe('none');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('a signed-in visitor: the marker is cleared and no sign-in is started', async () => {
    // The landing page, the only caller of consumeDemoStart, is not rendered
    // for a signed-in visitor, so only the clearing step runs.
    const history = { replaceState: vi.fn() };
    const fetchFn = vi.fn();
    expect(takeDemoStartMarker(demo(), history, demoDoc)).toBe(true);
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('any other marker value is cleared but never starts a sign-in', async () => {
    for (const search of ['?demo_start=0', '?demo_start=true', '?demo_start=']) {
      const history = { replaceState: vi.fn() };
      expect(takeDemoStartMarker(demo(search), history, demoDoc)).toBe(false);
      expect(history.replaceState).toHaveBeenCalledWith(null, '', '/');
    }
    const fetchFn = vi.fn();
    expect(await consumeDemoStart(fetchFn as any, demo(), demoDoc)).toBe('none');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('no marker, other parameters, or a page the server did not mark as the demo: nothing happens', async () => {
    const fetchFn = vi.fn(); const history = { replaceState: vi.fn() };
    for (const search of ['', '?demo=true', '?x=1']) expect(takeDemoStartMarker(demo(search), history, demoDoc)).toBe(false);
    expect(takeDemoStartMarker(demo(), history, plainDoc)).toBe(false);
    expect(history.replaceState).not.toHaveBeenCalled();
    expect(await consumeDemoStart(fetchFn as any, demo(), demoDoc)).toBe('none');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('fails safely: a refusal or a network error is "failed", with no retry', async () => {
    for (const fetchFn of [vi.fn().mockResolvedValue({ ok: false, status: 404 }), vi.fn().mockRejectedValue(new Error('net'))]) {
      takeDemoStartMarker(demo(), { replaceState: vi.fn() }, demoDoc);
      expect(await consumeDemoStart(fetchFn as any, demo(), demoDoc)).toBe('failed');
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(await consumeDemoStart(fetchFn as any, demo(), demoDoc)).toBe('none');
      expect(fetchFn).toHaveBeenCalledTimes(1);
    }
  });

  it('a click on the demo origin signs in directly, whatever the switch says', async () => {
    const fetchFn = ok(); const navigate = vi.fn();
    expect(await openDemo({ enabled: false, location: demo(''), doc: demoDoc, fetchFn: fetchFn as any, navigate })).toBe('signed-in');
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('the pages', () => {
  beforeEach(() => { vi.clearAllMocks(); global.fetch = vi.fn(); vi.unstubAllEnvs(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  // The main site: a page the server did not mark as the demo, on the production origin.
  const onProduction = () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { origin: 'https://app.therapybillai.com', pathname: '/', search: '', hash: '', href: 'https://app.therapybillai.com/', assign });
    return assign;
  };
  afterEach(() => { vi.unstubAllGlobals(); });

  it('landing on the main site: each button goes to the exact demo address and never calls a demo login', async () => {
    const assign = onProduction();
    render(<Landing />);
    const buttons = [screen.getByRole('button', { name: /Try Free Demo/ }), screen.getByRole('button', { name: /Try It Free/ })];
    for (const button of buttons) {
      expect(button).not.toBeDisabled();
      fireEvent.click(button);
      await waitFor(() => expect(button).not.toBeDisabled());
    }
    expect(assign).toHaveBeenCalledTimes(2);
    for (const call of assign.mock.calls) expect(call).toEqual(['https://demo.therapybillai.com/?demo_start=1']);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Demo opening soon/ })).toBeNull();
  });

  it('landing on the main site: arriving with the start marker does nothing here', async () => {
    const assign = onProduction();
    (window.location as any).search = '?demo_start=1';
    const replaceState = vi.spyOn(window.history, 'replaceState');
    expect(takeDemoStartMarker()).toBe(false);
    render(<Landing />);
    await new Promise((r) => setTimeout(r, 20));
    expect(replaceState).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    replaceState.mockRestore();
  });

  it('AuthModal on the main site: Try Demo goes to the demo address and never calls production demo login', async () => {
    const assign = onProduction();
    render(<AuthModal open onOpenChange={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Try Demo' });
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(assign).toHaveBeenCalledWith('https://demo.therapybillai.com/?demo_start=1');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('AuthModal still signs in with email and password through the unchanged route', async () => {
    (global.fetch as any).mockResolvedValue({ ok: false, status: 401, json: async () => ({ message: 'bad' }) });
    render(<AuthModal open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@example.test' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'not-a-real-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(String((global.fetch as any).mock.calls[0][0])).not.toContain('demo');
  });

  it('the patient-portal demo link is untouched', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync('client/src/pages/patients.tsx', 'utf8');
    expect(src).toContain('/patient-portal?demo=true');
    expect(fs.readFileSync('client/src/pages/patient-portal/index.tsx', 'utf8')).toContain("/api/patient-portal/demo-login");
  });
});
