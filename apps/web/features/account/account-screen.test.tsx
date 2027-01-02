// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const refreshMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: refreshMock }),
}));

const updateUserMock = vi.fn();
const sendVerificationEmailMock = vi.fn();
const changeEmailMock = vi.fn();
const changePasswordMock = vi.fn();
const getSessionMock = vi.fn();

vi.mock("@/lib/auth-client", () => ({
  isRateLimitedError: (err?: { status?: number; code?: string | null } | null) =>
    err?.status === 429 || err?.code === "TOO_MANY_REQUESTS",
  authClient: {
    updateUser: (...args: unknown[]) => updateUserMock(...args),
    sendVerificationEmail: (...args: unknown[]) => sendVerificationEmailMock(...args),
    changeEmail: (...args: unknown[]) => changeEmailMock(...args),
    changePassword: (...args: unknown[]) => changePasswordMock(...args),
    getSession: (...args: unknown[]) => getSessionMock(...args),
    signOut: vi.fn(),
  },
}));

import { AccountScreen } from "./account-screen";

function submitButtonForm(name: string) {
  const form = screen.getByRole("button", { name }).closest("form");
  if (!form) throw new Error(`Expected form for button "${name}"`);
  fireEvent.submit(form);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("AccountScreen invariants", () => {
  it("disables email changes for verified users when outbound email is unconfigured", () => {
    render(
      <AccountScreen
        user={{ name: "Alex", email: "alex@example.test", emailVerified: true }}
        emailConfigured={false}
        sessions={[]}
        backHref="/app"
        revokeSession={vi.fn()}
        revokeOtherSessions={vi.fn()}
      />,
    );

    expect(
      screen.getByText(
        "Outbound email must be configured on this server before changing a verified email address.",
      ),
    ).toBeTruthy();
    const button = screen.getByRole("button", { name: "Update email" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("shows accurate immediate-update copy when self-hosted without outbound email and confirmation copy when email is enabled", async () => {
    changeEmailMock.mockResolvedValueOnce({ data: { status: true }, error: null });
    getSessionMock.mockResolvedValueOnce({
      data: { user: { email: "new@example.test" } },
      error: null,
    });

    const { rerender } = render(
      <AccountScreen
        user={{ name: "Alex", email: "old@example.test", emailVerified: false }}
        emailConfigured={false}
        sessions={[]}
        backHref="/app"
        revokeSession={vi.fn()}
        revokeOtherSessions={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("New email address"), {
      target: { value: "new@example.test" },
    });
    submitButtonForm("Update email");

    expect(await screen.findByText("Email address updated.")).toBeTruthy();
    expect(screen.queryByText(/Confirmation email sent/i)).toBeNull();

    // If a duplicate address is silently ignored on a no-mail install, do not falsely claim update or email sent.
    changeEmailMock.mockResolvedValueOnce({ data: { status: true }, error: null });
    getSessionMock.mockResolvedValueOnce({
      data: { user: { email: "old@example.test" } },
      error: null,
    });
    fireEvent.change(screen.getByLabelText("New email address"), {
      target: { value: "taken@example.test" },
    });
    submitButtonForm("Update email");
    expect(
      await screen.findByText(
        "If that email address is available, your email address has been updated.",
      ),
    ).toBeTruthy();

    // Submitting same email clears stale notice and blocks request.
    fireEvent.change(screen.getByLabelText("New email address"), {
      target: { value: "old@example.test" },
    });
    submitButtonForm("Update email");
    expect(await screen.findByText("Enter a different email address.")).toBeTruthy();
    expect(screen.queryByText(/If that email address is available/i)).toBeNull();
    expect(changeEmailMock).toHaveBeenCalledTimes(2);

    // When outbound email IS configured, show confirmation-sent notice without calling getSession.
    changeEmailMock.mockResolvedValueOnce({ data: { status: true }, error: null });
    rerender(
      <AccountScreen
        user={{ name: "Alex", email: "old@example.test", emailVerified: true }}
        emailConfigured={true}
        sessions={[]}
        backHref="/app"
        revokeSession={vi.fn()}
        revokeOtherSessions={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("New email address"), {
      target: { value: "verified-new@example.test" },
    });
    submitButtonForm("Update email");
    expect(
      await screen.findByText(
        "Confirmation email sent. Follow the link in your inbox to finish updating your email.",
      ),
    ).toBeTruthy();
  });

  it("blocks invalid password changes client-side and surfaces HTTP 429 rate-limit errors", async () => {
    render(
      <AccountScreen
        user={{ name: "Alex", email: "alex@example.test", emailVerified: true }}
        emailConfigured={true}
        sessions={[]}
        backHref="/app"
        revokeSession={vi.fn()}
        revokeOtherSessions={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("Current password"), {
      target: { value: "current-password-1234" },
    });
    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "current-password-1234" },
    });
    fireEvent.change(screen.getByLabelText("Confirm new password"), {
      target: { value: "current-password-1234" },
    });
    submitButtonForm("Change password");
    expect(
      await screen.findByText("Choose a new password that differs from your current one."),
    ).toBeTruthy();
    expect(changePasswordMock).not.toHaveBeenCalled();

    changePasswordMock.mockResolvedValueOnce({
      data: null,
      error: { status: 429, statusText: "Too Many Requests", message: "Too many requests." },
    });
    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "brand-new-password-5678" },
    });
    fireEvent.change(screen.getByLabelText("Confirm new password"), {
      target: { value: "brand-new-password-5678" },
    });
    submitButtonForm("Change password");
    await waitFor(() =>
      expect(
        screen.getByText("Too many attempts. Please wait a few minutes and try again."),
      ).toBeTruthy(),
    );
  });
});
