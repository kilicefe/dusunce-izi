/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Netlify's build flag is not guaranteed to be present in a deployed function.
  env: { PILOT_TEXT_REVIEW: process.env.NETLIFY === 'true' ? 'true' : 'false' },
  experimental: {
    // Enable server actions
  },
};

export default nextConfig;
