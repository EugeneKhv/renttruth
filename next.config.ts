import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async headers() {
    return ["/account/:path*", "/admin/:path*"].map(source => ({
      source,
      headers: [
        { key: "Cache-Control", value: "private, no-store, max-age=0" },
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "X-Robots-Tag", value: "noindex, nofollow" },
      ],
    }));
  },
  logging: {
    incomingRequests: {
      ignore: [/^\/(?:api\/(?:auth|residency|reviews)|account|admin|sign-up|verify-email|sign-in|forgot-password|reset-password)(?:\/|\?|$)/],
    },
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
