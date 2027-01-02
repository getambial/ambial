// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const replaceMock = vi.fn();
const refreshMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: replaceMock, refresh: refreshMock }),
}));

const signInEmailMock = vi.fn();
const signUpEmailMock = vi.fn();
const sendVerificationEmailMock = vi.fn();
const requestPasswordResetMock = vi.fn();
const resetPasswordMock = vi.fn();

vi.mock("@/lib/auth-client", () => ({
  isRateLimitedError: (err?: { status?: number; code?: string | null } | null) =>
    err?.status === 429 || err?.code === "TOO_MANY_REQUESTS",
  authClient: {
    signIn: { email: (...args: unknown[]) => signInEmailMock(...args) },
    signUp: { email: (...args: unknown[]) => signUpEmailMock(...args) },
    sendVerificationEmail: (...args: unknown[]) => sendVerificationEmailMock(...args),
    requestPasswordReset: (...args: unknown[]) => requestPasswordResetMock(...args),
    resetPassword: (...args: unknown[]) => resetPasswordMock(...args),
  },
}));

import { AuthForm } from "./auth-form";
import { ForgotPasswordForm } from "./forgot-password-form";
import { ResetPasswordForm } from "./reset-password-form";
import { VerifyEmailCard } from "./verify-email-card";

function submitButtonForm(name: string) {
  const form = screen.getByRole("button", { name }).closest("form");
  if (!form) throw new Error(`Expected form for button "${name}"`);
  fireEvent.submit(form);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Auth form invariants", () => {
  it("blocks password reset submission when passwords mismatch or are too short", async () => {
    render(<ResetPasswordForm token="valid-token" linkError={null} />);

    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "short" },
    });
    fireEvent.change(screen.getByLabelText("Confirm new password"), {
      target: { value: "short" },
    });
    submitButtonForm("Set new password");

    expect(await screen.findByText("Password too short")).toBeTruthy();
    expect(resetPasswordMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "correct-horse-battery-1" },
    });
    fireEvent.change(screen.getByLabelText("Confirm new password"), {
      target: { value: "correct-horse-battery-2" },
    });
    submitButtonForm("Set new password");

    expect(await screen.findByText("The passwords do not match.")).toBeTruthy();
    expect(resetPasswordMock).not.toHaveBeenCalled();
  });

  it("shows invalid-link recovery UI when reset token is absent or errored", () => {
    render(<ResetPasswordForm token={null} linkError="INVALID_TOKEN" />);
    expect(screen.getByText("Reset link expired or invalid")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Request a new reset link" })).toBeTruthy();
  });

  it("hides reset form when outbound email is unconfigured and confirms non-enumerating submission when configured", async () => {
    const { rerender } = render(<ForgotPasswordForm emailConfigured={false} />);
    expect(screen.getByText("Password reset email is not configured")).toBeTruthy();

    requestPasswordResetMock.mockResolvedValueOnce({ data: { status: true }, error: null });
    rerender(<ForgotPasswordForm emailConfigured={true} />);

    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "founder@example.test" },
    });
    submitButtonForm("Send reset link");

    expect(await screen.findByText("Check your inbox")).toBeTruthy();
    expect(requestPasswordResetMock).toHaveBeenCalledWith({
      email: "founder@example.test",
      redirectTo: "/app/reset-password",
    });
  });

  it("offers inline verification resend on EMAIL_NOT_VERIFIED and shows check-inbox state after verified-required signup", async () => {
    signInEmailMock.mockResolvedValueOnce({
      data: null,
      error: { code: "EMAIL_NOT_VERIFIED", message: "Email not verified" },
    });
    sendVerificationEmailMock.mockResolvedValueOnce({ data: { status: true }, error: null });

    const { rerender } = render(<AuthForm mode="login" signUpOpen={true} emailConfigured={true} />);
    expect(screen.getByRole("link", { name: "Forgot password?" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "unverified@example.test" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "correct-horse-battery-staple" },
    });
    submitButtonForm("Sign in");

    const resendBtn = await screen.findByRole("button", { name: "Resend verification email" });
    fireEvent.click(resendBtn);
    await waitFor(() =>
      expect(sendVerificationEmailMock).toHaveBeenCalledWith({
        email: "unverified@example.test",
        callbackURL: "/app/verify-email?kind=verification",
      }),
    );

    signUpEmailMock.mockResolvedValueOnce({
      data: { user: { id: "u1" }, token: null },
      error: null,
    });
    rerender(<AuthForm mode="signup" emailConfigured={true} requireEmailVerification={true} />);
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Alex" } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "alex@example.test" } });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "correct-horse-battery-staple" },
    });
    submitButtonForm("Create account");

    expect(await screen.findByText("Check your inbox")).toBeTruthy();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it("recognises Better Auth HTTP 429 rate-limit responses without an error code and strips reset token from URL", async () => {
    window.history.replaceState(null, "", "/app/reset-password?token=secret-tok-123");
    resetPasswordMock.mockResolvedValueOnce({
      data: null,
      error: { status: 429, statusText: "Too Many Requests", message: "Too many requests." },
    });

    render(<ResetPasswordForm token="secret-tok-123" linkError={null} />);
    await waitFor(() => expect(window.location.search).toBe(""));

    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "brand-new-password-1234" },
    });
    fireEvent.change(screen.getByLabelText("Confirm new password"), {
      target: { value: "brand-new-password-1234" },
    });
    submitButtonForm("Set new password");

    expect(
      await screen.findByText("Too many attempts. Please wait a few minutes and try again."),
    ).toBeTruthy();
    expect(resetPasswordMock).toHaveBeenCalledWith({
      newPassword: "brand-new-password-1234",
      token: "secret-tok-123",
    });

    requestPasswordResetMock.mockResolvedValueOnce({
      data: null,
      error: { status: 429, statusText: "Too Many Requests", message: "Too many requests." },
    });
    cleanup();
    render(<ForgotPasswordForm emailConfigured={true} />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@example.test" } });
    submitButtonForm("Send reset link");
    expect(
      await screen.findByText("Too many attempts. Please wait a few minutes and try again."),
    ).toBeTruthy();
  });

  it("shows an unconfigured-email warning on direct /app/verify-email visits when email is disabled", () => {
    render(
      <VerifyEmailCard
        kind={null}
        linkError={null}
        signedIn={false}
        userEmail={null}
        emailVerified={false}
        emailConfigured={false}
      />,
    );
    expect(screen.getByText("Email verification is not configured")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resend verification email" })).toBeNull();
  });
});
