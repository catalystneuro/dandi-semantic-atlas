import type { NextConfig } from "next";

// The site is a static export. GitHub Pages serves it from a subfolder, which
// `npm run build:pages` passes in NEXT_PUBLIC_BASE_PATH.
const nextConfig: NextConfig = {
  output: "export",
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || undefined,
  trailingSlash: true,
  // Stop `next dev` from writing an AGENTS.md file into the repository.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default nextConfig;
