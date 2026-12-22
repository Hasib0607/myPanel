import test from "node:test";
import assert from "node:assert/strict";
import { githubHttpsRepositoryUrl, retrySourceTransport, sourceTransportFailure, tlsRepairWarning } from "./deploymentTransportRecovery.js";

test("GitHub SSH transports map only to the same repository on verified HTTPS", () => {
  for (const url of ["git@github.com:owner/repo.git", "ssh://git@github.com/owner/repo.git", "https://github.com/owner/repo"]) {
    assert.equal(githubHttpsRepositoryUrl(url), "https://github.com/owner/repo.git");
  }
  for (const url of ["https://github.com.evil.test/a/b", "git@gitlab.com:a/b", "https://github.com/a/../b", "https://user:token@github.com/a/b"]) {
    assert.equal(githubHttpsRepositoryUrl(url), null);
  }
});

test("temporary source network errors retry with a bound and backoff", async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await retrySourceTransport(async () => {
    if (++calls < 3) throw Error("Connection reset by peer");
    return "verified commit";
  }, async () => {}, async (ms) => { delays.push(ms); });
  assert.equal(result, "verified commit");
  assert.deepEqual(delays, [2000, 4000]);
  calls = 0;
  await assert.rejects(retrySourceTransport(async () => { calls++; throw Error("Connection timed out"); }, async () => {}, async () => {}), /repository_network/);
  assert.equal(calls, 3);
});

test("revoked credentials, changed host keys and Git TLS failures never bypass verification or loop", async () => {
  for (const [message, category] of [["Permission denied (publickey)", "repository_credentials"], ["Host key verification failed", "ssh_host_identity"], ["SSL certificate problem: certificate has expired", "git_tls"]]) {
    assert.equal(sourceTransportFailure(message).category, category);
    let calls = 0;
    await assert.rejects(retrySourceTransport(async () => { calls++; throw Error(message); }, async () => {}, async () => {}), new RegExp(category));
    assert.equal(calls, 1);
  }
});

test("failed HTTPS repair degrades a locally healthy release instead of throwing into rollback", async () => {
  for (const message of ["curl: (60) certificate has expired", "curl: (35) SSL handshake failed", "Certbot rate limited", "SSL repair service unreachable"]) {
    const warning = await tlsRepairWarning(async () => { throw Error(message); }, () => false);
    assert.match(warning!, /application passed local health/);
    assert.ok(warning!.includes(message));
  }
  assert.equal(await tlsRepairWarning(async () => null, () => false), null);
});

test("missing application assets remain fatal even during TLS recovery", async () => {
  const failure = Error("Missing public static assets");
  await assert.rejects(tlsRepairWarning(async () => { throw failure; }, (error) => error === failure), (error) => error === failure);
});
