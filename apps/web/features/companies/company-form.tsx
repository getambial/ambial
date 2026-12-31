"use client";

import { useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import { Feedback } from "@/components/ui/feedback";
import { TextField } from "@/components/ui/text-field";
import { t } from "@/i18n";
import { businessCountries, isBusinessProfile } from "@/lib/business-profile";
import type { AppCurrency } from "@/lib/currencies";
import {
  CALENDAR_YEAR_END,
  defaultFinancialYearEnd,
  defaultReportingCurrency,
  type FinancialYearEnd,
} from "@/lib/financial-year";
import { AccountingPeriodFields } from "./accounting-period-fields";
import { BusinessProfileFields, type BusinessProfileDraft } from "./business-profile-fields";

type CompanyFormState = { error: string };

const defaultCountryCode = businessCountries.length === 1 ? (businessCountries[0]?.code ?? "") : "";

export function CompanyForm({
  action,
}: {
  action: (state: CompanyFormState, data: FormData) => Promise<CompanyFormState>;
}) {
  const [profile, setProfile] = useState<BusinessProfileDraft>({
    countryCode: defaultCountryCode,
    businessType: "",
  });
  const [reportingCurrency, setReportingCurrency] = useState<AppCurrency>("GBP");
  const [financialYearEnd, setFinancialYearEnd] = useState<FinancialYearEnd>(CALENDAR_YEAR_END);
  const [currencyTouched, setCurrencyTouched] = useState(false);
  const [fyeTouched, setFyeTouched] = useState(false);
  const [state, formAction, pending] = useActionState(action, { error: "" });

  function handleProfileChange(next: BusinessProfileDraft) {
    setProfile(next);
    if (isBusinessProfile(next)) {
      if (!currencyTouched) setReportingCurrency(defaultReportingCurrency(next));
      if (!fyeTouched) setFinancialYearEnd(defaultFinancialYearEnd(next));
    }
  }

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
      <BusinessProfileFields
        value={profile}
        onChange={handleProfileChange}
        required
        disabled={pending}
      />
      <div className="border-t border-border pt-4">
        <AccountingPeriodFields
          reportingCurrency={reportingCurrency}
          financialYearEnd={financialYearEnd}
          onReportingCurrencyChange={(currency) => {
            setCurrencyTouched(true);
            setReportingCurrency(currency);
          }}
          onFinancialYearEndChange={(fye) => {
            setFyeTouched(true);
            setFinancialYearEnd(fye);
          }}
          disabled={pending}
          includeFormNames
        />
      </div>
      {state.error ? <Feedback tone="danger" title={state.error} /> : null}
      <Button type="submit" variant="primary" loading={pending} className="mt-2 w-full">
        {t("company.createCompany")}
      </Button>
    </form>
  );
}
