import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock

import yaml


HELPER = Path(__file__).with_name("preserve-config.py")
spec = importlib.util.spec_from_file_location("preserve_config", HELPER)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


class PreservationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "config.yaml"
        self.api = Mock()
        self.api.get_config_path.return_value = self.path
        self.api.load_config.side_effect = lambda: helper.read_config(self.path)
        self.api.save_config.side_effect = lambda cfg, **kwargs: self.write(cfg)

    def write(self, config):
        self.path.write_text(yaml.safe_dump(config), encoding="utf-8")

    def test_restores_only_explicit_values_after_migrations(self):
        self.write({"curator": {"stale_after_days": 30, "archive_after_days": 90}})
        self.api.migrate_config.side_effect = lambda **kwargs: self.write({
            "_config_version": 45,
            "curator": {"stale_after_days": 14, "archive_after_days": 30, "enabled": True},
            "other": {"migrated": True},
        })
        result = helper.migrate_preserving_retention(self.api)
        self.assertEqual(result["curator"], {
            "stale_after_days": 30, "archive_after_days": 90, "enabled": True,
        })
        self.assertEqual(result["_config_version"], 45)
        self.assertEqual(result["other"], {"migrated": True})
        self.api.migrate_config.assert_called_once_with(interactive=False, quiet=True)

    def test_custom_values_are_preserved(self):
        self.write({"curator": {"stale_after_days": 60, "archive_after_days": 180}})
        result = helper.migrate_preserving_retention(self.api)
        self.assertEqual(result["curator"]["archive_after_days"], 180)
        self.api.save_config.assert_not_called()

    def test_missing_key_is_not_backfilled_with_old_default(self):
        self.write({"curator": {"stale_after_days": 30}})
        self.api.migrate_config.side_effect = lambda **kwargs: self.write({"curator": {}})
        result = helper.migrate_preserving_retention(self.api)
        self.assertEqual(result["curator"], {"stale_after_days": 30})

    def test_missing_file_uses_upstream_defaults(self):
        helper.migrate_preserving_retention(self.api)
        self.api.migrate_config.assert_called_once()
        self.api.save_config.assert_not_called()

    def test_invalid_yaml_and_shapes_refuse_migration_and_writes(self):
        for text in ("curator: [", "- invalid", "curator: disabled"):
            with self.subTest(text=text):
                self.path.write_text(text, encoding="utf-8")
                with self.assertRaises((ValueError, yaml.YAMLError)):
                    helper.migrate_preserving_retention(self.api)
                self.assertEqual(self.path.read_text(encoding="utf-8"), text)
        self.api.migrate_config.assert_not_called()
        self.api.save_config.assert_not_called()

    def test_retention_restored_when_later_migration_fails(self):
        self.write({"curator": {"archive_after_days": 90}})

        def fail(**kwargs):
            self.write({"curator": {"archive_after_days": 30}})
            raise RuntimeError("migration failed")

        self.api.migrate_config.side_effect = fail
        with self.assertRaisesRegex(RuntimeError, "migration failed"):
            helper.migrate_preserving_retention(self.api)
        self.assertEqual(helper.read_config(self.path)["curator"]["archive_after_days"], 90)
        self.api.load_config.assert_not_called()

    def test_startup_stops_on_helper_failure_before_other_config_loads(self):
        compose = HELPER.parent.parent.joinpath("docker-compose.yml").read_text()
        invocation = "/opt/hermes/.venv/bin/python /opt/hermes-preserve-config.py || exit $$?"
        self.assertEqual(compose.count(invocation), 1)
        self.assertLess(compose.index(invocation), compose.index("from hermes_cli.config import load_config"))
        agent = yaml.safe_load(compose)["services"]["hermes-agent"]
        self.assertEqual(agent["environment"]["HERMES_SKIP_CONFIG_MIGRATION"], "1")
        self.assertEqual(agent["environment"]["S6_BEHAVIOUR_IF_STAGE2_FAILS"], "2")


@unittest.skipUnless(os.environ.get("HERMES_UPSTREAM_SOURCE"), "set HERMES_UPSTREAM_SOURCE to test real migrations")
class UpstreamMigrationTests(unittest.TestCase):
    def run_migration(self, initial, preserve):
        with tempfile.TemporaryDirectory() as home:
            config_path = Path(home) / "config.yaml"
            config_path.write_text(yaml.safe_dump(initial), encoding="utf-8")
            env = os.environ.copy()
            env.update(HERMES_HOME=home, PYTHONPATH=env["HERMES_UPSTREAM_SOURCE"])
            if preserve:
                code = "import runpy; runpy.run_path(" + repr(str(HELPER)) + ", run_name='__main__')"
            else:
                code = "from hermes_cli.config import migrate_config; migrate_config(interactive=False, quiet=True)"
            code += "; from hermes_cli.config import load_config; import json; print('RESULT=' + json.dumps(load_config()))"
            result = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            effective = json.loads(next(line[7:] for line in result.stdout.splitlines() if line.startswith("RESULT=")))
            raw = yaml.safe_load(config_path.read_text())
            return raw, effective

    def test_real_v44_regression_and_retention_fix(self):
        initial = {
            "_config_version": 43,
            "curator": {"stale_after_days": 30, "archive_after_days": 90},
            "model": {"provider": "azure-foundry", "default": "retention-test"},
        }
        _, broken = self.run_migration(initial, preserve=False)
        self.assertEqual([broken["curator"][key] for key in helper.RETENTION_KEYS], [14, 30])
        raw, fixed = self.run_migration(initial, preserve=True)
        self.assertEqual([fixed["curator"][key] for key in helper.RETENTION_KEYS], [30, 90])
        self.assertGreaterEqual(raw["_config_version"], 45)
        self.assertEqual(fixed["model"]["default"], "retention-test")
        self.assertEqual(fixed["model"]["provider"], "azure-foundry")
        _, restarted = self.run_migration(raw, preserve=True)
        self.assertEqual([restarted["curator"][key] for key in helper.RETENTION_KEYS], [30, 90])

    def test_real_partial_and_custom_policies(self):
        for curator in ({}, {"stale_after_days": 30}, {"stale_after_days": 60, "archive_after_days": 180}):
            with self.subTest(curator=curator):
                _, fixed = self.run_migration({"_config_version": 43, "curator": curator}, preserve=True)
                self.assertEqual(fixed["curator"]["stale_after_days"], curator.get("stale_after_days", 14))
                self.assertEqual(fixed["curator"]["archive_after_days"], curator.get("archive_after_days", 30))


@unittest.skipUnless(os.environ.get("HERMES_AGENT_TEST_IMAGE"), "set HERMES_AGENT_TEST_IMAGE to test the normal container entrypoint")
class ContainerStartupTests(unittest.TestCase):
    def boot(self, raw, code):
        created = subprocess.run([
            "docker", "create",
            "-e", "HERMES_SKIP_CONFIG_MIGRATION=1",
            "-e", "S6_BEHAVIOUR_IF_STAGE2_FAILS=2",
            "-e", "HERMES_DASHBOARD=0",
            os.environ["HERMES_AGENT_TEST_IMAGE"],
            "/opt/hermes/.venv/bin/python", "-c", code,
        ], capture_output=True, text=True, check=True)
        container = created.stdout.strip()
        try:
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "config.yaml"
                path.write_text(raw, encoding="utf-8")
                subprocess.run(["docker", "cp", str(path), container + ":/opt/data/config.yaml"], check=True, capture_output=True)
            return subprocess.run(["docker", "start", "-a", container], capture_output=True, text=True, timeout=180)
        finally:
            subprocess.run(["docker", "rm", "-fv", container], check=True, capture_output=True)

    def test_default_entrypoint_preserves_policy_before_command(self):
        initial = {"_config_version": 43, "curator": {"stale_after_days": 30, "archive_after_days": 90}}
        # No migration/helper call in CMD: the init hook must already have
        # completed, before the supervised dashboard/gateways are started.
        result = self.boot(yaml.safe_dump(initial), (
            "from hermes_cli.config import load_config; c=load_config(); "
            "assert c['_config_version'] >= 45, c['_config_version']; "
            "assert c['curator']['stale_after_days'] == 30; "
            "assert c['curator']['archive_after_days'] == 90; "
            "print('RETENTION_STARTUP_OK')"
        ))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("RETENTION_STARTUP_OK", result.stdout)

    def test_default_entrypoint_refuses_invalid_config(self):
        result = self.boot("curator: [", "print('INVALID_CONFIG_CMD_RAN')")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("INVALID_CONFIG_CMD_RAN", result.stdout)


if __name__ == "__main__":
    unittest.main()
