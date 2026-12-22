# Release cancellation

Deploy History has a final X action in mobile cards and the desktop table. It is
available for QUEUED/RUNNING releases; completed releases remain read-only. The
existing authenticated cancellation route checks deployment ownership and returns
409 when activation has already completed.

Cancellation is persisted before removing queue jobs and signalling sysagent.
Build/install/migration and Git subprocesses are registered by release ID in
private `/run/vps-panel-release-cancellations` records. File locking prevents a
spawn/cancel race across agent workers; Linux process start times protect against
stale PID reuse. Agent restarts retain cancellation markers and process records.
Cancellation kills only the registered build process groups. The internal release
tag is stripped before runtime start and excluded from generated dotenv files.

Worker steps check cancellation before and after commands, and retry signal
delivery every two seconds while a command is in flight. Before the runtime
switch, cancellation removes the inactive artifact and leaves the existing
runtime untouched. A cancellation during the runtime switch follows the existing
rollback recovery path. Release status and active-artifact publication share a
database transaction, so a cancelled release cannot subsequently publish itself
as successful. Cancellation after completed activation is rejected.

Polling and webhook redelivery skip a cancelled commit. A newer commit can still
auto-deploy; an explicit manual deployment creates a new release and can retry
the same commit.

Validation: API TypeScript compilation and frontend production build passed.
The 32 selected domain/SSL/transport Node tests and 13 Python tests passed,
including killing a build subprocess tree, preserving another release's process,
and preventing commands from starting after cancellation. The final durable
registry passed the cancellation tests again. Production source/build activation
and an authenticated end-to-end live cancellation test have not been performed;
the user elected to handle the remaining deployment work before Git push.
