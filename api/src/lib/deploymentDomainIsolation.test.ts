import test from "node:test";
import assert from "node:assert/strict";
import { isolateDeploymentDomain } from "./deploymentDomainIsolation.js";

test("expired SSL on the same VPS is a skipped domain, never a deployment exception", async () => {
  const result = await isolateDeploymentDomain("local.example", "domain configuration", async () => {
    throw Error("HTTPS certificate has expired; DNS points to this VPS");
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.warning, /deployment continues/);
});

test("bad domains do not stop the remaining domain tasks", async () => {
  const visited: string[] = [];
  const results = [];
  for (const domain of ["expired.example", "dns.example", "proxy.example", "healthy.example"]) {
    results.push(await isolateDeploymentDomain(domain, "publish and check", async () => {
      visited.push(domain);
      if (domain !== "healthy.example") throw Error(`${domain} failed`);
      return "HTTP 200";
    }));
  }
  assert.deepEqual(visited, ["expired.example", "dns.example", "proxy.example", "healthy.example"]);
  assert.deepEqual(results.map((result) => result.ok), [false, false, false, true]);
});

test("all domain failure categories return warnings instead of rejecting", async () => {
  const warnings = [];
  for (const failure of ["SSL repair failed", "DNS unavailable", "Nginx route rejected", "HTTP 503", "Missing public static assets at domain"]) {
    const result = await isolateDeploymentDomain("broken.example", "public check", async () => { throw Error(failure); });
    if (!result.ok) warnings.push(result.warning);
  }
  assert.equal(warnings.length, 5);
  assert.ok(warnings.every((warning) => warning.includes("deployment continues")));
});
