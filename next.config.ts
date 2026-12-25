import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  poweredByHeader: false,
  // Publiczna wizytówka (NFC / QR) pod krótkim adresem /karta
  rewrites: async () => [{ source: '/karta', destination: '/karta.html' }],
};

export default nextConfig;
