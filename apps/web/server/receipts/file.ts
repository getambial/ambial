import { t } from "@/i18n/server";
import { RECEIPT_MAX_BYTES } from "../../lib/receipts";
import { ReceiptError } from "./receipt-error";

export async function receiptFile(file: File) {
  if (
    !file ||
    typeof file.arrayBuffer !== "function" ||
    file.size < 1 ||
    file.size > RECEIPT_MAX_BYTES
  )
    throw new ReceiptError("validation", t("server.receiptFileSizeInvalid"));
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.length !== file.size || bytes.length > RECEIPT_MAX_BYTES)
    throw new ReceiptError("validation", t("server.receiptFileSizeInvalid"));
  let contentType: string;
  if (
    bytes.subarray(0, 5).toString() === "%PDF-" &&
    bytes.subarray(-1024).includes(Buffer.from("%%EOF"))
  )
    contentType = "application/pdf";
  else if (
    bytes.length >= 12 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.subarray(-12, -8).equals(Buffer.alloc(4)) &&
    bytes.subarray(-8, -4).toString() === "IEND"
  )
    contentType = "image/png";
  else if (
    bytes.length >= 4 &&
    bytes[0] === 255 &&
    bytes[1] === 216 &&
    bytes[2] === 255 &&
    bytes.at(-2) === 255 &&
    bytes.at(-1) === 217
  )
    contentType = "image/jpeg";
  else throw new ReceiptError("validation", t("server.receiptFileInvalid"));
  const fileName = file.name
    .split(/[\\/]/)
    .at(-1)
    ?.replace(/\p{Cc}/gu, "")
    .trim();
  if (!fileName || fileName.length > 255)
    throw new ReceiptError("validation", t("server.receiptFileNameInvalid"));
  return { bytes, contentType, fileName };
}
