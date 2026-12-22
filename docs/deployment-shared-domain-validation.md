# Shared Next.js deployment validation

## Domain failures do not reject application releases

Domain binding, proxy setup, certificate readiness and public-route checks are
isolated from application build/runtime activation. A failed domain task produces
a warning and is skipped. If the selected route cannot be configured, the worker
tries another bound route. When no domain works, a release that passes its own
build and local runtime health can still activate with `DEGRADED` health and domain
warnings. Public-domain failures do not trigger application rollback.

If HTTPS is requested but the certificate is expired, missing or unusable, the
worker skips rewriting that domain's route. It does not downgrade that existing
HTTPS route as part of the deployment. This also applies when DNS still points at
this VPS. A broken domain can remain unreachable until its underlying problem is
repaired; other domains and the application's deployment continue.

The periodic SSL renewal watch remains every **12 hours**
(`GUARDIAN_SSL_RENEW_INTERVAL_MS=43200000`), with the existing 30-day renewal lead
time. Deployment-triggered TLS warnings can also request a repair watch. DNS
ownership checks and certificate verification remain enforced.

## Repository transport failures

Transient source transport errors retry at most three times with backoff.
GitHub SSH repository URLs can use the already connected token over verified HTTPS
for the same repository, with the configured SSH transport as a fallback if the
token path fails. Credentials stay in the command environment, not repository URLs.
SSH remains noninteractive, verifies host identity, and has connection/keepalive
bounds. Git HTTP transfers stop after 30 seconds without data.

Revoked credentials, changed SSH host identity and invalid Git HTTPS certificates
produce specific repair instructions. They do not disable verification or deploy
unverified source. Source/build failures in isolated releases check and retain a
healthy running artifact without restarting it or attempting an unnecessary
rollback. A new private-source deployment still requires valid repository access.

## Original incident

For shared Next.js/Node.js deployments, the saved primary domain can outlive its
public DNS mapping. A stale primary must not prevent a healthy release from being
validated through another bound hostname on the same VPS.

The worker preserves the configured primary in the database. When public A
records for it are available but do not include this VPS, the worker can use a
bound alias with public A records pointing to this VPS and a reusable HTTPS
certificate for proxy publishing and deployment health checks. It records both
hostnames in the release log under `Using bound HTTPS domain for shared deployment
validation`. Unknown DNS, single-domain apps, and deployments with no qualifying
alias retain the normal primary-domain checks. Laravel deployments retain their
primary-domain behavior.

The system agent excludes expired certificates and certificates with missing or
invalid expiration dates from reusable-certificate results. Files existing on
disk alone do not make a certificate reusable.

Incident observed on 2026-12-19: `next-speed-up-2` built commit `f9d57387783c`
successfully, but its primary `allinonedigitalbd.com` had public DNS pointing away
from the VPS and a local certificate that expired on 2026-12-12. Both activation
and automatic rollback failed on curl exit code 60. A live bound alias,
`nextsoftpremium.com`, provides a valid HTTPS validation route. This change does
not renew or change DNS for domains served elsewhere.

Regression coverage includes domain isolation, probe selection, transport retries,
SSL queue outcomes, certificate reuse, and noninteractive Git/SSH environment.

Validation on the VPS: TypeScript compilation passed; 23 Node tests and 9 Python
tests passed. Two consecutive full deployments succeeded: `f9d57387783c` in
160 seconds, followed by `0bfafacf67ea` in 160 seconds. The second release was
`RUNNING` / `HEALTHY`, with its active artifact Git SHA matching the deployment
record. Public and local HTTPS checks returned HTTP 200.

The subsequent domain-isolation/transport hardening passed 34 Node tests and 28
Python tests. A controlled unavailable-source-revision deployment on the VPS
failed as expected while the active artifact, deployed commit and runtime PID
remained unchanged; the application stayed `RUNNING` / `HEALTHY` and no rollback
or restart was attempted. The live repeatable SSL-watch schedule was verified as
`43200000` milliseconds (12 hours).

After hardening, the final full deployment of `0bfafacf67ea` succeeded in 147
seconds and the deployment returned to `RUNNING` / `HEALTHY`.
