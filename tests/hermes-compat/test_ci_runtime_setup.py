"""Exercise embedded rootless setup with fake Docker/service commands only."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / '.github/workflows/verify-hermes-compat.yml'


class CIRuntimeSetupTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.calls = self.root / 'calls'
        self.config = self.root / 'config/docker/daemon.json'
        self.config.parent.mkdir(parents=True)
        self.original = {'storage-driver': 'fuse-overlayfs', 'log-opts': {'max-size': '10m'},
                         'registry-mirrors': ['https://existing.invalid']}
        self.config.write_text(json.dumps(self.original))
        self.env = dict(os.environ, HOME=str(self.root), XDG_CONFIG_HOME=str(self.root / 'config'),
                        RUNNER_ENVIRONMENT='self-hosted', DOCKER_HOST=f'unix:///run/user/{os.getuid()}/docker.sock',
                        CALLS=str(self.calls), PATH=str(self.bin) + os.pathsep + os.environ['PATH'])
        self.stub('docker', '''
printf 'docker %s\\n' "$*" >> "$CALLS"
case "$*" in
  'info --format {{json .SecurityOptions}}')
    if [ "${INFO_FAIL:-false}" = true ]; then exit 37; fi
    if [ "${ROOTLESS:-true}" = true ]; then printf '["name=rootless"]\\n'; else printf '["name=seccomp"]\\n'; fi ;;
  'info --format {{json .RegistryConfig.Mirrors}}') printf '["https://mirror.gcr.io"]\\n' ;;
  'system df') printf 'fixture disk report\\n' ;;
  *) exit 93 ;;
esac
''')
        self.stub('systemctl', '''
printf 'systemctl %s\\n' "$*" >> "$CALLS"
[ "$*" = '--user restart docker.service' ] || exit 94
exit "${RESTART_EXIT:-0}"
''')
        self.stub('sudo', 'printf "unexpected sudo\\n" >> "$CALLS"; exit 95\n')
        self.stub('df', 'printf "df %s\\n" "$*" >> "$CALLS"\n')
        workflow = yaml.safe_load(WORKFLOW.read_text())
        self.steps = {s.get('name'): s['run'] for s in workflow['jobs']['runtime']['steps'] if 'run' in s}

    def stub(self, name, body):
        script = self.bin / name
        script.write_text('#!/bin/sh\n' + body)
        script.chmod(0o755)

    def run_step(self, name='Configure Docker Hub cache for the default builder'):
        self.assertIsNotNone(shutil.which('jq'), 'CI runtime setup requires the preinstalled jq tool')
        return subprocess.run(['bash', '-e', '-c', self.steps[name]], env=self.env,
                              capture_output=True, text=True, timeout=10)

    def call_lines(self):
        return self.calls.read_text().splitlines() if self.calls.exists() else []

    def test_bind_mounted_configuration_is_readable_before_stack_start(self):
        workflow = yaml.safe_load(WORKFLOW.read_text())
        steps = workflow['jobs']['runtime']['steps']
        readable = next(i for i, step in enumerate(steps)
                        if step.get('run', '').strip() == 'chmod -R a+rX config')
        start = next(i for i, step in enumerate(steps)
                     if step.get('name') == 'Start isolated compatibility stack')
        self.assertLess(readable, start)

    def test_preserves_daemon_options_and_adds_mirror_idempotently(self):
        for _ in range(2):
            result = self.run_step()
            self.assertEqual(result.returncode, 0, result.stderr)
            expected = dict(self.original, **{'registry-mirrors': ['https://existing.invalid', 'https://mirror.gcr.io']})
            self.assertEqual(json.loads(self.config.read_text()), expected)
            self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.call_lines().count('systemctl --user restart docker.service'), 2)
        self.assertFalse(any('sudo' in line or 'prune' in line for line in self.call_lines()))

    def test_creates_missing_account_configuration(self):
        self.config.unlink()
        result = self.run_step()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(self.config.read_text()), {'registry-mirrors': ['https://mirror.gcr.io']})

    def test_refuses_host_socket_before_docker_or_configuration_writes(self):
        self.env['DOCKER_HOST'] = 'unix:///var/run/docker.sock'
        result = self.run_step()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.call_lines(), [])
        self.assertEqual(json.loads(self.config.read_text()), self.original)

    def test_refuses_nonrootless_daemon_without_restarting_or_writing(self):
        self.env['ROOTLESS'] = 'false'
        result = self.run_step()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(line.startswith('systemctl') for line in self.call_lines()))
        self.assertEqual(json.loads(self.config.read_text()), self.original)

    def test_info_failure_cannot_pass_the_jq_pipeline(self):
        self.env['INFO_FAIL'] = 'true'
        result = self.run_step()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(line.startswith('systemctl') for line in self.call_lines()))
        self.assertEqual(json.loads(self.config.read_text()), self.original)

    def test_user_service_restart_failure_stops_the_step(self):
        self.env['RESTART_EXIT'] = '38'
        result = self.run_step()
        self.assertEqual(result.returncode, 38)
        self.assertNotIn('docker info --format {{json .RegistryConfig.Mirrors}}', self.call_lines())

    def test_selfhosted_disk_step_only_reports_account_disk_usage(self):
        result = self.run_step('Free runner disk space')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.call_lines(), ['docker system df', 'df -h /'])
        self.assertEqual(json.loads(self.config.read_text()), self.original)


if __name__ == '__main__':
    unittest.main()
