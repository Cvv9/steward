"""Run upstream migrations without shortening explicitly configured skill retention."""

from pathlib import Path

import yaml


RETENTION_KEYS = ("stale_after_days", "archive_after_days")


def read_config(path):
    try:
        raw = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("Hermes config.yaml must contain a mapping")
    curator = raw.get("curator", {})
    if not isinstance(curator, dict):
        raise ValueError("Hermes curator configuration must contain a mapping")
    return raw


def migrate_preserving_retention(config_api):
    path = config_api.get_config_path()
    raw = read_config(path)
    curator = raw.get("curator", {})
    explicit = {key: curator[key] for key in RETENTION_KEYS if key in curator}

    # Run the whole migration ladder; do not pre-stamp its schema version or
    # bypass unrelated migrations. Restore from raw YAML, not merged defaults.
    try:
        config_api.migrate_config(interactive=False, quiet=True)
    finally:
        if explicit:
            migrated = read_config(path)
            updated = migrated.setdefault("curator", {})
            if any(key not in updated or updated[key] != value for key, value in explicit.items()):
                updated.update(explicit)
                config_api.save_config(
                    migrated,
                    preserve_keys={("curator", key) for key in explicit},
                )
    return config_api.load_config()


if __name__ == "__main__":
    from hermes_cli import config

    migrate_preserving_retention(config)
    print("Migrated Hermes configuration with explicit curator retention preserved")
