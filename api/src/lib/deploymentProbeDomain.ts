import type { BoundDomain } from "./deploymentDomainSsl.js";

// Keep the configured primary in the database. A shared app can use another
// bound hostname for deployment validation when the primary has moved away.
export async function selectDeploymentProbeDomain(
  primary: BoundDomain | null,
  domains: BoundDomain[],
  ip: string,
  resolve: (name: string) => Promise<string[]>,
  httpsReady: (domain: BoundDomain) => Promise<boolean>
) {
  if (!primary || domains.length < 2 || primary.name.startsWith("*.")) return primary;
  const records: string[] = await resolve(primary.name).catch(() => [] as string[]);
  // Unknown DNS and proxied domains remain subject to the normal health checks.
  if (!records.length || records.includes(ip)) return primary;
  for (const candidate of domains) {
    if (candidate.name === primary.name || candidate.name.startsWith("*.")) continue;
    const addresses: string[] = await resolve(candidate.name).catch(() => [] as string[]);
    if (addresses.includes(ip) && await httpsReady(candidate)) return candidate;
  }
  return primary;
}
