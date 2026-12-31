import { t } from "@/i18n";
import { useId } from "react";
import { NativeSelect } from "@/components/ui";
import { businessCountries } from "@/lib/business-profile";

export type BusinessProfileDraft = { countryCode: string; businessType: string };

export function BusinessProfileFields({
  value,
  onChange,
  required = false,
  disabled = false,
}: {
  value: BusinessProfileDraft;
  onChange: (value: BusinessProfileDraft) => void;
  required?: boolean;
  disabled?: boolean;
}) {
  const id = useId();
  const country = businessCountries.find((item) => item.code === value.countryCode);
  return (
    <>
      <div className="grid gap-1.5">
        <label htmlFor={`${id}-country`} className="text-body font-medium">
          {t("company.countryOfRegistration")}
        </label>
        <NativeSelect
          id={`${id}-country`}
          name="countryCode"
          value={value.countryCode}
          onChange={(event) =>
            onChange({ countryCode: event.currentTarget.value, businessType: "" })
          }
          required={required}
          disabled={disabled}
          aria-describedby={`${id}-hint`}
        >
          <option value="">{t("company.selectACountry")}</option>
          {businessCountries.map((item) => (
            <option key={item.code} value={item.code}>
              {item.name}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div className="grid gap-1.5">
        <label htmlFor={`${id}-type`} className="text-body font-medium">
          {t("company.businessType")}
        </label>
        <NativeSelect
          id={`${id}-type`}
          name="businessType"
          value={value.businessType}
          onChange={(event) => onChange({ ...value, businessType: event.currentTarget.value })}
          required={required}
          disabled={disabled || !country}
          aria-describedby={`${id}-hint`}
        >
          <option value="">{t("company.selectABusinessType")}</option>
          {country?.businessTypes.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </NativeSelect>
        <p id={`${id}-hint`} className="text-caption text-muted-foreground">
          {t("company.supportedBusinessHint", {
            countries: businessCountries.map((item) => item.name).join(", "),
          })}
        </p>
      </div>
    </>
  );
}
