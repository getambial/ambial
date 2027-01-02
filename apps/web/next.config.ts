import path from "node:path";
import type { NextConfig } from "next";

const config: NextConfig = {
  ...(process.env.AMBIAL_STANDALONE === "true"
    ? { output: "standalone", outputFileTracingRoot: path.join(import.meta.dirname, "../..") }
    : {}),
  transpilePackages: ["@ambial/core"],
  serverExternalPackages: ["unpdf", "@react-pdf/renderer"],
  devIndicators: false,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
        ],
      },
    ];
  },
  async redirects() {
    return [
      ...["/companies/:path*", "/login", "/signup", "/api/auth/:path*"].map((source) => ({
        source,
        destination: `/app${source}`,
        permanent: true,
      })),
      { source: "/i/:token", destination: "/invoice/:token", permanent: true },
      { source: "/cn/:token", destination: "/credit-note/:token", permanent: true },
    ];
  },
};

export default config;
