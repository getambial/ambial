"use client";

import { t } from "@/i18n";

import { LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { authClient } from "@/lib/auth-client";

export function SignOutButton({ iconOnly = false }: { iconOnly?: boolean }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function signOut() {
    setPending(true);
    setError("");
    try {
      const result = await authClient.signOut();
      if (result.error) throw new Error(t("company.signOutFailed"));
      router.replace("/app/login");
      router.refresh();
    } catch {
      setPending(false);
      setError(t("company.signOutFailedMessage"));
    }
  }
  return (
    <div>
      {iconOnly ? (
        <IconButton label={t("company.signOut")} loading={pending} onClick={signOut}>
          <LogOut />
        </IconButton>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          loading={pending}
          leadingIcon={<LogOut />}
          onClick={signOut}
        >
          {t("company.signOut")}
        </Button>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-caption text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
