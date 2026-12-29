import { t } from "@/i18n";
import type { Receipt } from "@/lib/receipts";
import { receiptFileUrl } from "./receipt-client";

export function ReceiptPreview({ companyId, receipt }: { companyId: string; receipt: Receipt }) {
  const url = receiptFileUrl(companyId, receipt.id);
  return (
    <figure className="m-0 grid gap-2">
      {receipt.contentType === "application/pdf" ? (
        <iframe
          src={url}
          title={t("documents.previewOfFile", { fileName: receipt.fileName })}
          className="h-[420px] w-full rounded-md border border-border bg-subtle"
        />
      ) : (
        // biome-ignore lint/performance/noImgElement: authenticated receipt files are served directly.
        <img
          src={url}
          alt={receipt.fileName}
          className="max-h-[420px] w-full rounded-md border border-border bg-subtle object-contain"
        />
      )}
      <figcaption className="text-caption text-muted-foreground">
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="font-medium text-foreground underline underline-offset-4"
        >
          {t("documents.openOriginalFile")}
        </a>
      </figcaption>
    </figure>
  );
}
