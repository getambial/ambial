import { t } from "@/i18n";
import Link from "next/link";

import { AuthFrame } from "@/features/auth/auth-frame";

export default function CompanyNotFound() {
  return (
    <AuthFrame>
      <h1>{t("app.companyUnavailable")}</h1>
      <p className="mt-2 text-muted-foreground">{t("app.companyNotFound")}</p>
      <Link
        href="/app"
        className="mt-6 inline-block font-medium text-primary underline-offset-4 hover:underline"
      >
        {t("app.goToCompanies")}
      </Link>
    </AuthFrame>
  );
}
