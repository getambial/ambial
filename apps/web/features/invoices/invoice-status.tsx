import { t } from "@/i18n";
import { Badge, type BadgeTone } from "@/components/ui/badge";

const statusLabels = {
  draft: t("invoices.draft"),
  issued: t("invoices.issued"),
  unpaid: t("invoices.unpaid"),
  overdue: t("invoices.overdue"),
  paid: t("invoices.paid"),
  credited: t("invoices.credited"),
  void: t("invoices.void"),
};
const statusTones: Record<keyof typeof statusLabels, BadgeTone> = {
  draft: "neutral",
  issued: "neutral",
  unpaid: "neutral",
  overdue: "warning",
  paid: "success",
  credited: "accent",
  void: "danger",
};

export function InvoiceStatus({ status }: { status: keyof typeof statusLabels }) {
  return <Badge tone={statusTones[status]}>{statusLabels[status]}</Badge>;
}
