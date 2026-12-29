"use client";

import { t } from "@/i18n";

import { useActionState, useState } from "react";

import { Button } from "@/components/ui/button";
import { Feedback } from "@/components/ui/feedback";
import { TextField } from "@/components/ui/text-field";
import { BusinessProfileFields, type BusinessProfileDraft } from "./business-profile-fields";

type CompanyFormState = { error: string };

export function CompanyForm({
  action,
}: {
  action: (state: CompanyFormState, data: FormData) => Promise<CompanyFormState>;
}) {
  const [profile, setProfile] = useState<BusinessProfileDraft>({
    countryCode: "",
    businessType: "",
  });
  const [state, formAction, pending] = useActionState(action, { error: "" });
  return (
    <form action={formAction} className="grid gap-4">
      <TextField
        id="company-name"
        name="name"
        label={t("company.companyName")}
        autoComplete="organization"
        required
        maxLength={120}
        disabled={pending}
        hint={t("company.companyNameHint")}
      />
      <BusinessProfileFields value={profile} onChange={setProfile} required disabled={pending} />
      {state.error ? <Feedback tone="danger" title={state.error} /> : null}
      <Button type="submit" variant="primary" loading={pending} className="mt-2 w-full">
        {t("company.createCompany")}
      </Button>
    </form>
  );
}
