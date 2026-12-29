import { expect, it } from "vitest";
import { receiptFile } from "./file";

it("identifies a PNG from its bytes when a browser supplies a generic content type", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB0kAAAAASUVORK5CYII=",
    "base64",
  );
  const result = await receiptFile(
    new File([png], "pixel.png", { type: "application/octet-stream" }),
  );
  expect(result).toEqual({ bytes: png, contentType: "image/png", fileName: "pixel.png" });
});

it("cleans paths and control characters from the original filename", async () => {
  const pdf = Buffer.from("%PDF-1.4\nReceipt\n%%EOF");
  const result = await receiptFile(new File([pdf], "folder/receipt\n.pdf", { type: "text/plain" }));
  expect(result).toEqual({ bytes: pdf, contentType: "application/pdf", fileName: "receipt.pdf" });
});

it("rejects an image signature without its complete file ending", async () => {
  const bytes = Buffer.from([255, 216, 255, 0]);
  await expect(
    receiptFile(new File([bytes], "broken.jpg", { type: "image/jpeg" })),
  ).rejects.toMatchObject({ code: "validation" });
});
