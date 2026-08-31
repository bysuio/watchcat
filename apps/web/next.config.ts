import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Produces a self-contained server, so the runtime image needs no node_modules install.
  output: 'standalone',
};

export default nextConfig;
