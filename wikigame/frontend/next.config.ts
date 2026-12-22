/** @type {import('next').NextConfig} */
const nextConfig = {
  // Type errors fail the build (they were previously silenced with ignoreBuildErrors).
  reactStrictMode: true,
  turbopack: {
    root: __dirname,
  },
};

export default nextConfig;