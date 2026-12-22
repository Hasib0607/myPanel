"""Persist release cancellation across workers/restarts without accepting arbitrary PIDs."""
import fcntl
import json
import os
import re
import signal
from contextlib import contextmanager
from pathlib import Path

_MARKERS = Path('/run/vps-panel-release-cancellations')
TAG = 'PANEL_DEPLOY_RELEASE_ID'


def marker(release_id):
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', release_id):
        raise ValueError('Invalid release id')
    _MARKERS.mkdir(mode=0o700, parents=True, exist_ok=True)
    return _MARKERS / release_id


@contextmanager
def locked(release_id):
    target = marker(release_id)
    with target.with_suffix('.lock').open('a') as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield target


def identity(pid):
    try:
        # Linux start time disambiguates stale/reused process IDs after agent restarts.
        return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[19]
    except (OSError, IndexError):
        return None


def spawn(command, release_id, **kwargs):
    import subprocess
    if not release_id:
        return subprocess.Popen(command, **kwargs)
    with locked(release_id) as target:
        if target.exists():
            return None
        process = subprocess.Popen(command, **kwargs)
        record = target.with_name(f'{release_id}.{process.pid}.json')
        record.write_text(json.dumps({'pid': process.pid, 'start': identity(process.pid)}))
        return process


def unregister(release_id, process):
    if release_id:
        with locked(release_id) as target:
            target.with_name(f'{release_id}.{process.pid}.json').unlink(missing_ok=True)


def cancel(release_id):
    with locked(release_id) as target:
        target.touch(mode=0o600)
        killed = 0
        for record in _MARKERS.glob(f'{release_id}.*.json'):
            try:
                entry = json.loads(record.read_text())
                pid = entry['pid']
                if entry['start'] is not None and identity(pid) == entry['start']:
                    os.killpg(pid, signal.SIGKILL)
                    killed += 1
                else:
                    record.unlink(missing_ok=True)
            except (ProcessLookupError, FileNotFoundError):
                record.unlink(missing_ok=True)
        return {'cancelled': True, 'killedProcessGroups': killed}
