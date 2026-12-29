"use client";

import { invoiceValidationMessage } from "@/lib/invoice-validation-message";

import { t } from "@/i18n";

import { validateCompanyLogo } from "@ambial/core/invoices";
import NextImage from "next/image";
import { ImageIcon, Upload } from "lucide-react";
import { useId, useRef, useState } from "react";

import { Button, Feedback } from "@/components/ui";

async function prepareLogo(file: File): Promise<string> {
  if (file.type !== "image/png" && file.type !== "image/jpeg") {
    throw new Error(t("company.logoUnsupportedFormat"));
  }
  if (file.size > 10 * 1024 * 1024) {
    throw new Error(t("company.logoTooLarge"));
  }
  const image = new Image();
  const url = URL.createObjectURL(file);
  try {
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error(t("company.logoPreparationFailed"));
    let edge = Math.min(640, Math.max(image.naturalWidth, image.naturalHeight));
    do {
      const scale = edge / Math.max(image.naturalWidth, image.naturalHeight);
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const result = canvas.toDataURL(file.type, 0.9);
      try {
        return validateCompanyLogo(result);
      } catch {
        edge = Math.floor(edge * 0.75);
      }
    } while (edge >= 40);
    throw new Error(t("company.logoCannotFit"));
  } catch (reason) {
    if (reason instanceof Error && reason.name !== "EncodingError") throw reason;
    throw new Error(t("company.logoCannotOpen"));
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function CompanyLogoField({
  value,
  onChange,
  onProcessingChange,
}: {
  value?: string;
  onChange: (value: string | undefined) => void;
  onProcessingChange: (processing: boolean) => void;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState("");

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex h-24 w-36 items-center justify-center rounded-md border border-border bg-card p-3">
          {value ? (
            <NextImage
              width={144}
              height={96}
              unoptimized
              src={value}
              alt={t("company.companyLogoPreview")}
              className="max-h-full max-w-full object-contain"
            />
          ) : (
            <ImageIcon className="size-6 text-muted-foreground" aria-hidden="true" />
          )}
        </div>
        <div className="grid justify-items-start gap-2">
          <Button
            leadingIcon={<Upload />}
            loading={processing}
            onClick={() => inputRef.current?.click()}
            aria-describedby={`${id}-hint`}
          >
            {processing
              ? t("company.preparingLogo")
              : value
                ? t("company.replaceLogo")
                : t("company.uploadLogo")}
          </Button>
          {value ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={processing}
              onClick={() => {
                setError("");
                onChange(undefined);
              }}
            >
              {t("company.removeLogo")}
            </Button>
          ) : null}
        </div>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg"
        aria-label={t("company.companyLogoFile")}
        className="sr-only"
        tabIndex={-1}
        disabled={processing}
        onChange={async (event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!file) return;
          setProcessing(true);
          onProcessingChange(true);
          setError("");
          try {
            onChange(await prepareLogo(file));
          } catch (reason) {
            setError(invoiceValidationMessage(reason, t("company.logoPreparationError")));
          } finally {
            setProcessing(false);
            onProcessingChange(false);
          }
        }}
      />
      <p id={`${id}-hint`} className="text-caption text-muted-foreground">
        {t("company.logoUploadHint")}
      </p>
      {error ? <Feedback title={error} tone="danger" /> : null}
    </div>
  );
}
