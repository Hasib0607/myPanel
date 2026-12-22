import os
import sys
import threading
import time
import unittest
import uuid
import tempfile
import app.release_cancellation as registry
from pathlib import Path
from app.command import run_command
from app.release_cancellation import TAG, cancel, marker


class ReleaseCancellationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.old_markers = registry._MARKERS
        registry._MARKERS = Path(self.directory.name)

    def tearDown(self):
        registry._MARKERS = self.old_markers
        self.directory.cleanup()

    def test_cancel_kills_command_tree_and_preserves_other_release(self):
        release = 'test-' + uuid.uuid4().hex
        sibling = 'test-' + uuid.uuid4().hex
        pidfile = Path('/tmp/' + release)
        result = {}
        script = 'import subprocess,time,pathlib; p=subprocess.Popen(["sleep","60"]); pathlib.Path(sys.argv[1]).write_text(str(p.pid)); time.sleep(60)'
        script = 'import sys;' + script
        worker = threading.Thread(target=lambda: result.update(run_command([sys.executable, '-c', script, str(pidfile)], env={TAG: release}, allow_live=True)))
        other = {}
        sibling_worker = threading.Thread(target=lambda: other.update(run_command([sys.executable, '-c', 'import time; time.sleep(1); print("survived")'], env={TAG: sibling}, allow_live=True)))
        worker.start()
        sibling_worker.start()
        try:
            deadline = time.monotonic() + 5
            while not pidfile.exists() and time.monotonic() < deadline:
                time.sleep(.02)
            self.assertTrue(pidfile.exists())
            self.assertEqual(cancel(release)['killedProcessGroups'], 1)
            worker.join(3)
            self.assertFalse(worker.is_alive())
            self.assertNotEqual(result['returncode'], 0)
            sibling_worker.join(3)
            self.assertEqual(other['returncode'], 0)
            self.assertIn('survived', other['stdout'])
            child = int(pidfile.read_text())
            stat = Path(f'/proc/{child}/stat')
            self.assertTrue(not stat.exists() or stat.read_text().split()[2] == 'Z')
            blocked = run_command([sys.executable, '-c', 'raise Exception("must not spawn")'], env={TAG: release}, allow_live=True)
            self.assertEqual(blocked['returncode'], 130)
        finally:
            cancel(release)
            worker.join(3)
            marker(release).unlink(missing_ok=True)
            pidfile.unlink(missing_ok=True)

    def test_rejects_invalid_release_identifier(self):
        with self.assertRaises(ValueError):
            cancel('../escape')
