"use client";

import { t } from "@/i18n";

import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";

export function InvoicePrintButton() {
  return (
    <Button leadingIcon={<Printer />} onClick={() => window.print()}>
      {t("invoices.printInvoice")}
    </Button>
  );
}
