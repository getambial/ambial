import { t } from "@/i18n";
import Link from "next/link";
import { redirect } from "next/navigation";

import { AuthFrame } from "@/features/auth/auth-frame";
import { CompanyForm } from "@/features/companies/company-form";
import { SignOutButton } from "@/features/shell/sign-out-button";
import { listCompanies } from "@/server/companies";
import { getUser } from "@/server/session";
import { createCompanyAction } from "./actions";

export default async function NewCompanyPage() {
  const user = await getUser();
  if (!user) redirect("/app/login");
  const companies = await listCompanies(user.id);
  const firstCompany = companies[0];
  return (
    <AuthFrame>
      <div className="grid gap-6">
        <div>
          <h1>{firstCompany ? t("app.newCompany") : t("app.firstCompany")}</h1>
          <p className="mt-2 text-muted-foreground">{t("app.multipleCompanies")}</p>
        </div>
        <CompanyForm action={createCompanyAction} />
        {firstCompany ? (
          <Link
            className="text-center text-primary underline-offset-4 hover:underline"
            href={`/app/companies/${firstCompany.id}`}
          >
            {t("app.backToCompanies")}
          </Link>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
            <Link
              href="/app/account"
              className="min-w-0 break-all text-caption text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              {user.email}
            </Link>
            <SignOutButton />
          </div>
        )}
      </div>
    </AuthFrame>
  );
}
