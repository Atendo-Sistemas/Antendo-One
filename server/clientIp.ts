// Rodada 5 de segurança (2026-12-23), recuperado da imagem em produção
// elolog-app:deploy-1.8.95-20261223-r5 para restaurar a paridade com o Git.
import net from 'node:net';
const CLOUDFLARE_PROXY_CIDRS = [
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "108.162.192.0/18",
  "131.0.72.0/22",
  "141.101.64.0/18",
  "162.158.0.0/15",
  "172.64.0.0/13",
  "173.245.48.0/20",
  "188.114.96.0/20",
  "190.93.240.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32"
];
const DEFAULT_TRUSTED_PROXY_CIDRS = [
  "loopback",
  "10.0.2.0/24",
  ...CLOUDFLARE_PROXY_CIDRS
];
const NAMED_RANGES = /* @__PURE__ */ new Set(["loopback"]);
export function isValidTrustedProxyEntry(entry) {
  const value = entry.trim().toLowerCase();
  if (!value) return false;
  if (NAMED_RANGES.has(value)) return true;
  if (value === "true" || value === "*" || value.startsWith("::ffff:")) return false;
  const [address, prefix, ...rest] = value.split("/");
  if (rest.length > 0 || !net.isIP(address)) return false;
  if (prefix === void 0) return true;
  if (!/^\d+$/.test(prefix)) return false;
  const bits = Number(prefix);
  const max = net.isIPv4(address) ? 32 : 128;
  return bits > 0 && bits <= max;
}
export function trustedProxySetting(env = process.env) {
  const raw = String(env.TRUSTED_PROXY_CIDRS || "").trim();
  const entries = raw ? raw.split(",").map((item) => item.trim()).filter(Boolean) : [...DEFAULT_TRUSTED_PROXY_CIDRS];
  const valid = entries.filter((entry) => {
    const ok = isValidTrustedProxyEntry(entry);
    if (!ok) console.warn(`TRUSTED_PROXY_CIDRS: entrada ignorada por ser inv\xE1lida/insegura: ${entry}`);
    return ok;
  });
  return valid.length > 0 ? valid : ["loopback"];
}
export function normalizeIp(value) {
  let ip = String(value || "").trim().toLowerCase();
  if (ip.startsWith("::ffff:") && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  const zone = ip.indexOf("%");
  if (zone > 0) ip = ip.slice(0, zone);
  return net.isIP(ip) ? ip : void 0;
}
export function requestIpFrom(req) {
  return normalizeIp(req?.ip) || normalizeIp(req?.socket?.remoteAddress);
}
