import Image from "next/image";

/** The approved wordmark, shared by the app and its component preview. */
export function AmbialLogo({ width = 132 }: { width?: number }) {
  return (
    <Image
      src="/brand/ambial-logo.png"
      alt="Ambial"
      width={806}
      height={176}
      unoptimized
      loading="eager"
      style={{ display: "block", width, height: "auto" }}
    />
  );
}
