import type { NextConfig } from "next";

const PAGE_CSP = [
  "default-src 'self'",
  "style-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
const THUMBNAIL_SOURCES = "https://*.ytimg.com https://img.youtube.com";
export const GUEST_CSP = `${PAGE_CSP}; frame-src 'none'; img-src 'self' ${THUMBNAIL_SOURCES}`;
export const HOST_CSP = [
  PAGE_CSP,
  "script-src 'self' https://www.youtube.com/iframe_api https://www.youtube.com/s/player/ https://s.ytimg.com/yts/jsbin/",
  `img-src 'self' data: ${THUMBNAIL_SOURCES}`,
  "frame-src https://www.youtube.com",
  "connect-src 'self' https://www.youtube.com",
].join("; ");

const pageHeaders = (csp: string) => [
  { key: "Content-Security-Policy", value: csp },
  { key: "Cache-Control", value: "no-store" },
];

const nextConfig: NextConfig = {
  async rewrites() {
    return [
      { source: "/", destination: "/index.html" },
      { source: "/r/:room", destination: "/guest.html" },
      { source: "/host/:room", destination: "/host.html" },
    ];
  },
  async headers() {
    return [
      { source: "/", headers: pageHeaders(GUEST_CSP) },
      { source: "/index.html", headers: pageHeaders(GUEST_CSP) },
      { source: "/guest.html", headers: pageHeaders(GUEST_CSP) },
      { source: "/r/:path*", headers: pageHeaders(GUEST_CSP) },
      { source: "/host.html", headers: pageHeaders(HOST_CSP) },
      { source: "/host/:path*", headers: pageHeaders(HOST_CSP) },
    ];
  },
};

export default nextConfig;
