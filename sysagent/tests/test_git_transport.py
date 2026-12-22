import unittest
from unittest.mock import patch

from app.routers import deployments


class GitTransportTests(unittest.TestCase):
    def test_git_ssh_is_noninteractive_and_keeps_host_identity_checks(self):
        env = deployments.git_base_env()
        self.assertEqual(env["GIT_TERMINAL_PROMPT"], "0")
        self.assertIn("BatchMode=yes", env["GIT_SSH_COMMAND"])
        self.assertIn("StrictHostKeyChecking=yes", env["GIT_SSH_COMMAND"])
        self.assertIn("ConnectTimeout=15", env["GIT_SSH_COMMAND"])
        self.assertEqual(env["GIT_HTTP_LOW_SPEED_TIME"], "30")

    def test_token_is_passed_via_environment_without_disabling_tls_or_ssh_checks(self):
        with patch.object(deployments, "ensure_git_runtime_paths"):
            env = deployments.git_auth_env("test-token-only")
        self.assertEqual(env["GIT_CONFIG_KEY_0"], "http.https://github.com/.extraheader")
        self.assertIn("StrictHostKeyChecking=yes", env["GIT_SSH_COMMAND"])
        self.assertNotIn("GIT_SSL_NO_VERIFY", env)
