"use client";

import { invoiceValidationMessage } from "@/lib/invoice-validation-message";

import { t } from "@/i18n";

import { validateBillingParty, type BillingParty } from "@ambial/core/invoices";
import { validateSellerLogo } from "@/lib/company-logo";
import { getCountryFieldSpec, validateAndNormalizeSellerByCountry } from "@/lib/country-packs";
import type { VatSettings } from "@/lib/vat";
import { type FormEvent, useEffect, useId, useState } from "react";
import {
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Feedback,
  TextField,
  Textarea,
} from "@/components/ui";
import { bankDetailFields } from "@/features/invoices/bank-detail-fields";
import { BillingAddressFields } from "@/features/invoices/billing-address-fields";
import type { InvoiceActionResult } from "@/features/invoices/invoice-actions";
import { CompanyPage } from "@/features/shell/company-page";
import { useOptionalShell } from "@/features/shell/shell-context";
import { type BusinessProfile, isBusinessProfile } from "@/lib/business-profile";
import {
  getCompanyCapabilities,
  hasCompanyPermission,
  resolvePackEntity,
} from "@/lib/company-capabilities";
import type { CategoryList, CompanySettingsInput } from "@/lib/categories";
import type { AppCurrency } from "@/lib/currencies";
import {
  CALENDAR_YEAR_END,
  type FinancialYearEnd,
  sameFinancialYearEnd,
} from "@/lib/financial-year";
import type { OpeningBalancesData } from "@/lib/opening-balances";
import type { PeriodLockSummary } from "@/lib/period-locks";
import { AccountingPeriodFields } from "./accounting-period-fields";
import { BusinessProfileFields, type BusinessProfileDraft } from "./business-profile-fields";
import { CompanyLogoField } from "./company-logo-field";
import { ExpenseCategorySettings } from "./expense-category-settings";
import { LockDateSettings } from "./lock-date-settings";
import { OpeningBalancesSettings } from "./opening-balances-settings";

export function CompanySettings({
  companyName,
  businessProfile,
  vatSettings = { registered: false, effectiveFrom: null },
  reportingCurrency = "GBP",
  financialYearEnd = CALENDAR_YEAR_END,
  today,
  seller,
  categories,
  openingBalances,
  periodLock,
  save,
}: {
  companyName: string;
  businessProfile: BusinessProfile | null;
  vatSettings?: VatSettings;
  reportingCurrency?: AppCurrency;
  financialYearEnd?: FinancialYearEnd;
  today?: string;
  seller: BillingParty | null;
  categories: CategoryList;
  openingBalances?: OpeningBalancesData;
  periodLock?: PeriodLockSummary;
  save: (changes: CompanySettingsInput) => Promise<InvoiceActionResult<CompanySettingsInput>>;
}) {
  const id = useId();
  const shell = useOptionalShell();
  const canManageSettings = shell
    ? hasCompanyPermission(shell.capabilities.role, "settings.manage")
    : true;
  const [draft, setDraft] = useState<BillingParty>(
    seller ?? {
      name: companyName,
      email: "",
      addressLine1: "",
      addressLine2: "",
      city: "",
      postalCode: "",
      country: "United Kingdom",
    },
  );
  const [profileDraft, setProfileDraft] = useState<BusinessProfileDraft>(
    businessProfile ?? { countryCode: "", businessType: "" },
  );
  const [savedProfile, setSavedProfile] = useState(profileDraft);
  const profileDirty = JSON.stringify(savedProfile) !== JSON.stringify(profileDraft);
  const [vatDraft, setVatDraft] = useState<VatSettings>(vatSettings);
  const [savedVat, setSavedVat] = useState<VatSettings>(vatSettings);
  const vatDirty = JSON.stringify(savedVat) !== JSON.stringify(vatDraft);
  const currencyLocked = Boolean(periodLock?.lockDate);
  const [currencyDraft, setCurrencyDraft] = useState<AppCurrency>(reportingCurrency);
  const [savedCurrency, setSavedCurrency] = useState<AppCurrency>(reportingCurrency);
  useEffect(() => {
    if (currencyLocked) setCurrencyDraft(savedCurrency);
  }, [currencyLocked, savedCurrency]);
  const currencyDirty = !currencyLocked && savedCurrency !== currencyDraft;
  const [fyeDraft, setFyeDraft] = useState<FinancialYearEnd>(financialYearEnd);
  const [savedFye, setSavedFye] = useState<FinancialYearEnd>(financialYearEnd);
  const fyeDirty = !sameFinancialYearEnd(savedFye, fyeDraft);
  const [savedSeller, setSavedSeller] = useState(draft);
  const [savedCategories, setSavedCategories] = useState(categories);
  const [categoryDraft, setCategoryDraft] = useState(categories);
  const sellerDirty = JSON.stringify(savedSeller) !== JSON.stringify(draft);
  const categoriesDirty =
    JSON.stringify(savedCategories.items) !== JSON.stringify(categoryDraft.items);
  const dirty =
    sellerDirty || categoriesDirty || profileDirty || vatDirty || currencyDirty || fyeDirty;
  const [pending, setPending] = useState(false);
  const [processingLogo, setProcessingLogo] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timeout = window.setTimeout(() => setSaved(false), 3000);
    return () => window.clearTimeout(timeout);
  }, [saved]);
  function resetChanges() {
    setDraft(savedSeller);
    setProfileDraft(savedProfile);
    setVatDraft(savedVat);
    setCurrencyDraft(savedCurrency);
    setFyeDraft(savedFye);
    setCategoryDraft(savedCategories);
    setError("");
    setSaved(false);
  }
  function update<K extends keyof BillingParty>(key: K, value: BillingParty[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
    setSaved(false);
    setError("");
  }
  const activeCountryCode = profileDraft.countryCode || savedProfile.countryCode || null;
  const activeBusinessType = profileDraft.businessType || savedProfile.businessType || null;
  const activeProfileCandidate =
    activeCountryCode && activeBusinessType
      ? { countryCode: activeCountryCode, businessType: activeBusinessType }
      : null;
  const activeProfile = isBusinessProfile(activeProfileCandidate) ? activeProfileCandidate : null;
  const resolvedDraftEntity = resolvePackEntity(activeProfile);
  const actorRole = shell?.company.role;
  const draftCapabilities = getCompanyCapabilities({
    company: {
      businessProfile: activeProfile,
      vatSettings: vatDraft,
    },
    role: actorRole,
  });
  const savedCapabilities = getCompanyCapabilities({
    company: {
      businessProfile: isBusinessProfile(savedProfile) ? savedProfile : null,
      vatSettings: savedVat,
    },
    role: actorRole,
  });
  // Unincorporated sole-proprietor entities do not carry a corporate registration number.
  const hideCompanyNumber = Boolean(
    resolvedDraftEntity?.entity.capabilities.ownerEquity &&
      !resolvedDraftEntity.entity.capabilities.dividends,
  );
  const supportsVat = draftCapabilities.vat.supported;
  const companyNumberSpec = getCountryFieldSpec(activeCountryCode, "company-number", "company");
  const vatNumberSpec = getCountryFieldSpec(activeCountryCode, "vat-number", "company");
  const sortCodeSpec = getCountryFieldSpec(activeCountryCode, "sort-code", "bank-account");
  const accountNumberSpec = getCountryFieldSpec(
    activeCountryCode,
    "account-number",
    "bank-account",
  );
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManageSettings || pending || processingLogo) return;
    setError("");
    setSaved(false);
    setPending(true);
    try {
      const changes: CompanySettingsInput = {};
      if (profileDirty) {
        if (!isBusinessProfile(profileDraft)) {
          throw new Error(t("company.businessProfileInvalid"));
        }
        changes.businessProfile = profileDraft;
      }
      if (vatDirty) {
        changes.vatSettings = {
          registered: vatDraft.registered,
          effectiveFrom: vatDraft.registered ? vatDraft.effectiveFrom || null : null,
        };
      }
      if (currencyDirty) changes.reportingCurrency = currencyDraft;
      if (fyeDirty) changes.financialYearEnd = fyeDraft;
      if (sellerDirty) {
        validateSellerLogo(draft);
        changes.seller = validateAndNormalizeSellerByCountry(
          validateBillingParty(draft),
          activeCountryCode,
        );
      }
      if (categoriesDirty) changes.categories = categoryDraft;
      const result = await save(changes);
      if ("error" in result) setError(result.error);
      else {
        if (result.data.businessProfile) {
          setProfileDraft(result.data.businessProfile);
          setSavedProfile(result.data.businessProfile);
        }
        if (result.data.vatSettings) {
          setVatDraft(result.data.vatSettings);
          setSavedVat(result.data.vatSettings);
        }
        if (result.data.reportingCurrency) {
          setCurrencyDraft(result.data.reportingCurrency);
          setSavedCurrency(result.data.reportingCurrency);
        }
        if (result.data.financialYearEnd) {
          setFyeDraft(result.data.financialYearEnd);
          setSavedFye(result.data.financialYearEnd);
        }
        if (result.data.seller) {
          setDraft(result.data.seller);
          setSavedSeller(result.data.seller);
        }
        if (result.data.categories) {
          setCategoryDraft(result.data.categories);
          setSavedCategories(result.data.categories);
        }
        setSaved(true);
      }
    } catch (reason) {
      setError(invoiceValidationMessage(reason, t("company.companyDetailsSaveFailed")));
    } finally {
      setPending(false);
    }
  }
  return (
    <CompanyPage>
      <div className="max-w-[820px]">
        <header className="sticky top-0 z-10 -mx-1 flex min-h-14 items-center justify-between gap-4 border-b border-border/60 bg-card/95 px-1 py-2 backdrop-blur-xs">
          <h1>{t("company.companySettings")}</h1>
          {canManageSettings ? (
            <div className="flex items-center gap-2">
              {dirty && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={processingLogo || pending}
                  onClick={resetChanges}
                >
                  {t("company.cancel")}
                </Button>
              )}
              <Button
                size="sm"
                variant="primary"
                type="submit"
                form={id}
                loading={pending}
                disabled={processingLogo || !dirty}
              >
                {pending ? t("company.saving") : t("company.save")}
              </Button>
            </div>
          ) : null}
        </header>
        {!canManageSettings && (
          <Feedback tone="info" title={t("company.settingsReadOnlyNotice")} className="mt-4" />
        )}
        {error && <Feedback tone="danger" title={error} className="mt-4" />}
        <form id={id} onSubmit={submit} className="pt-5">
          <fieldset
            disabled={pending || !canManageSettings}
            className="m-0 grid min-w-0 gap-4 border-0 p-0"
          >
            <Card>
              <CardHeader>
                <CardTitle>{t("company.companyDetails")}</CardTitle>
              </CardHeader>
              <CardBody className="grid gap-4">
                <TextField
                  id={`${id}-name`}
                  label={t("company.companyNameOnInvoices")}
                  placeholder={t("company.companyNamePlaceholder")}
                  required
                  autoComplete="organization"
                  value={draft.name}
                  onChange={(e) => update("name", e.currentTarget.value)}
                />
                <TextField
                  id={`${id}-email`}
                  label={t("company.emailForInvoices")}
                  placeholder={t("company.invoiceEmailPlaceholder")}
                  type="email"
                  autoComplete="email"
                  value={draft.email}
                  onChange={(e) => update("email", e.currentTarget.value)}
                />
                {!businessProfile && !savedProfile.countryCode && (
                  <p className="text-body text-muted-foreground">
                    {t("company.businessProfileConfirmationHint")}
                  </p>
                )}
                <BusinessProfileFields
                  value={profileDraft}
                  required={profileDirty}
                  onChange={(value) => {
                    setProfileDraft(value);
                    setSaved(false);
                    setError("");
                  }}
                />
              </CardBody>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>{t("company.accounting")}</CardTitle>
              </CardHeader>
              <CardBody className="grid gap-4">
                <AccountingPeriodFields
                  reportingCurrency={currencyLocked ? savedCurrency : currencyDraft}
                  financialYearEnd={fyeDraft}
                  lockDate={periodLock?.lockDate ?? null}
                  today={today}
                  onReportingCurrencyChange={(value) => {
                    setCurrencyDraft(value);
                    setSaved(false);
                    setError("");
                  }}
                  onFinancialYearEndChange={(value) => {
                    setFyeDraft(value);
                    setSaved(false);
                    setError("");
                  }}
                />
              </CardBody>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>{t("company.billingAddress")}</CardTitle>
              </CardHeader>
              <CardBody className="grid gap-4">
                <BillingAddressFields draft={draft} update={update} />
              </CardBody>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>{t("company.branding")}</CardTitle>
              </CardHeader>
              <CardBody className="grid gap-4">
                <CompanyLogoField
                  value={draft.logoDataUrl}
                  onChange={(value) => update("logoDataUrl", value)}
                  onProcessingChange={setProcessingLogo}
                />
              </CardBody>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>{t("company.registration")}</CardTitle>
              </CardHeader>
              <CardBody className="grid gap-4">
                {!hideCompanyNumber && (
                  <TextField
                    id={`${id}-company-number`}
                    label={t("company.companyRegistrationNumber")}
                    placeholder={
                      companyNumberSpec?.placeholder ?? t("company.registrationNumberPlaceholder")
                    }
                    hint={companyNumberSpec?.hint}
                    value={draft.companyNumber ?? ""}
                    onChange={(e) => update("companyNumber", e.currentTarget.value)}
                  />
                )}
                <TextField
                  id={`${id}-vat`}
                  label={t("company.vatNumber")}
                  placeholder={vatNumberSpec?.placeholder ?? t("company.vatNumberPlaceholder")}
                  hint={vatNumberSpec?.hint}
                  value={draft.vatNumber ?? ""}
                  onChange={(e) => update("vatNumber", e.currentTarget.value)}
                />
                {supportsVat && (
                  <div className="grid gap-3 border-t border-border/60 pt-4">
                    <label
                      htmlFor={`${id}-vat-registered`}
                      className="flex items-start gap-2.5 text-body"
                    >
                      <input
                        id={`${id}-vat-registered`}
                        type="checkbox"
                        checked={vatDraft.registered}
                        onChange={(e) => {
                          const registered = e.currentTarget.checked;
                          setVatDraft((current) => ({
                            registered,
                            effectiveFrom: registered ? current.effectiveFrom : null,
                          }));
                          setSaved(false);
                          setError("");
                        }}
                        className="mt-1 accent-foreground"
                      />
                      <span className="grid gap-0.5">
                        <span className="font-medium text-foreground">
                          {t("company.vatRegistered")}
                        </span>
                        <span className="text-caption text-muted-foreground">
                          {t("company.vatRegisteredHint")}
                        </span>
                      </span>
                    </label>
                    {vatDraft.registered && (
                      <TextField
                        id={`${id}-vat-effective-from`}
                        label={t("company.vatEffectiveFrom")}
                        hint={t("company.vatEffectiveFromHint")}
                        type="date"
                        value={vatDraft.effectiveFrom ?? ""}
                        onChange={(e) => {
                          const effectiveFrom = e.currentTarget.value || null;
                          setVatDraft((current) => ({
                            ...current,
                            effectiveFrom,
                          }));
                          setSaved(false);
                          setError("");
                        }}
                      />
                    )}
                  </div>
                )}
              </CardBody>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>{t("company.paymentTerms")}</CardTitle>
              </CardHeader>
              <CardBody className="grid gap-4">
                <TextField
                  id={`${id}-days`}
                  label={t("company.paymentDueInDays")}
                  type="number"
                  min={0}
                  max={365}
                  step={1}
                  placeholder={t("company.paymentDaysPlaceholder")}
                  value={draft.paymentTermsDays ?? ""}
                  onChange={(e) =>
                    update(
                      "paymentTermsDays",
                      e.currentTarget.value === "" ? undefined : e.currentTarget.valueAsNumber,
                    )
                  }
                />
                <div className="grid gap-1.5">
                  <label htmlFor={`${id}-instructions`} className="text-body font-medium">
                    {t("company.paymentTerms")}
                  </label>
                  <Textarea
                    id={`${id}-instructions`}
                    value={draft.paymentInstructions ?? ""}
                    placeholder={t("company.paymentTermsPlaceholder")}
                    onChange={(e) => update("paymentInstructions", e.currentTarget.value)}
                  />
                </div>
              </CardBody>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>{t("company.bankDetails")}</CardTitle>
              </CardHeader>
              <CardBody className="grid gap-4 sm:grid-cols-2">
                {bankDetailFields.map(({ key, label, placeholder }) => {
                  const specPlaceholder =
                    key === "sortCode"
                      ? sortCodeSpec?.placeholder
                      : key === "accountNumber"
                        ? accountNumberSpec?.placeholder
                        : undefined;
                  return (
                    <TextField
                      key={key}
                      id={`${id}-${key}`}
                      label={label}
                      placeholder={specPlaceholder ?? placeholder}
                      value={draft[key] ?? ""}
                      onChange={(e) => update(key, e.currentTarget.value)}
                    />
                  );
                })}
              </CardBody>
            </Card>
            <ExpenseCategorySettings
              key={savedCategories.revision}
              items={categoryDraft.items}
              onChange={(items) => {
                setCategoryDraft({ ...categoryDraft, items });
                setSaved(false);
                setError("");
              }}
            />
          </fieldset>
        </form>
        {openingBalances && (
          <OpeningBalancesSettings
            data={openingBalances}
            supportsDirectorLoan={savedCapabilities.directorLoans.report.status === "active"}
          />
        )}
        {periodLock && <LockDateSettings initial={periodLock} />}
      </div>
      {saved && (
        <Feedback
          tone="success"
          title={t("company.saved")}
          className="fixed bottom-5 right-5 z-20 shadow-surface"
        />
      )}
    </CompanyPage>
  );
}
