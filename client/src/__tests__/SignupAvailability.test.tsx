/**
 * The sign-up page asks the server whether self-service sign-up is available
 * (GET /api/auth/signup-status) and says so up front instead of refusing
 * after the form is filled in. The server enforces the switch either way;
 * this file covers only what the page shows. Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import SignupPage from '@/pages/signup';

const toastMock = vi.fn();
vi.mock('@/hooks/use-toast', () => ({
  useToast: () => ({ toast: toastMock }),
}));

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  toastMock.mockReset();
  fetchMock = vi.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('sign-up page availability', () => {
  it('shows a notice and no form when self-service sign-up is off', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { selfSignupEnabled: false }));

    render(<SignupPage />);

    const notice = await screen.findByTestId('signup-unavailable');
    expect(notice.textContent).toMatch(/by invitation/i);
    expect(notice.textContent).toContain('daniel@therapybillai.com');
    expect(screen.queryByLabelText('Practice Name')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create Practice' })).toBeNull();
    expect(screen.getByText('Log in')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/signup-status');
  });

  it('shows the form when self-service sign-up is on', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { selfSignupEnabled: true }));

    render(<SignupPage />);

    expect(await screen.findByLabelText('Practice Name')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create Practice' })).toBeTruthy();
    expect(screen.queryByTestId('signup-unavailable')).toBeNull();
  });

  it('shows neither the form nor the notice until the check answers', async () => {
    let answer: (value: Response) => void = () => {};
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { answer = resolve; }));

    render(<SignupPage />);

    expect(screen.getByTestId('signup-checking')).toBeTruthy();
    expect(screen.queryByLabelText('Practice Name')).toBeNull();
    expect(screen.queryByTestId('signup-unavailable')).toBeNull();

    answer(jsonResponse(200, { selfSignupEnabled: false }));
    expect(await screen.findByTestId('signup-unavailable')).toBeTruthy();
  });

  it('falls back to the form when the check itself fails', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    const first = render(<SignupPage />);
    expect(await screen.findByLabelText('Practice Name')).toBeTruthy();
    first.unmount();

    fetchMock.mockResolvedValueOnce(jsonResponse(500, { message: 'error' }));
    render(<SignupPage />);
    expect(await screen.findByLabelText('Practice Name')).toBeTruthy();
  });

  it('shows the server message when a submit is refused', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { selfSignupEnabled: true }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse(403, {
        message: 'New account sign-up is not available right now. Please contact us to get started.',
        code: 'SELF_SIGNUP_DISABLED',
      }),
    );

    render(<SignupPage />);

    fireEvent.change(await screen.findByLabelText('Practice Name'), { target: { value: 'Synthetic Practice' } });
    fireEvent.change(screen.getByLabelText('First Name'), { target: { value: 'Sam' } });
    fireEvent.change(screen.getByLabelText('Last Name'), { target: { value: 'Sample' } });
    fireEvent.change(screen.getByLabelText('Email Address'), { target: { value: 'owner@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'SecurePass1!' } });
    fireEvent.change(screen.getByLabelText('Confirm Password'), { target: { value: 'SecurePass1!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Practice' }));

    await waitFor(() => expect(toastMock).toHaveBeenCalled());
    expect(toastMock.mock.calls[0][0]).toMatchObject({
      title: 'Error',
      description: 'New account sign-up is not available right now. Please contact us to get started.',
      variant: 'destructive',
    });
    expect(fetchMock.mock.calls[1][0]).toBe('/api/auth/signup');
  });
});
