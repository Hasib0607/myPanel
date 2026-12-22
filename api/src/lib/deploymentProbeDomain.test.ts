import test from "node:test";
import assert from "node:assert/strict";
import { selectDeploymentProbeDomain } from "./deploymentProbeDomain.js";

const primary = { id: "old", name: "old.example", forceSsl: true };
const alias = { id: "live", name: "live.example", forceSsl: true };
const ip = "192.0.2.1";

test("shared app validates a live HTTPS binding when primary DNS moved elsewhere", async () => {
  const selected = await selectDeploymentProbeDomain(primary, [primary, alias], ip,
    async (name) => name === primary.name ? ["192.0.2.2"] : [ip], async () => true);
  assert.equal(selected, alias);
});

test("unknown DNS, local primary, and missing valid alternatives retain primary checks", async () => {
  for (const records of [[], [ip]]) {
    assert.equal(await selectDeploymentProbeDomain(primary, [primary, alias], ip,
      async () => records, async () => true), primary);
  }
  assert.equal(await selectDeploymentProbeDomain(primary, [primary, alias], ip,
    async (name) => name === primary.name ? ["192.0.2.2"] : [ip], async () => false), primary);
  assert.equal(await selectDeploymentProbeDomain(primary, [primary], ip,
    async () => ["192.0.2.2"], async () => true), primary);
});
