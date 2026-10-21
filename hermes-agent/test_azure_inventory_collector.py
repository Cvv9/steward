"""Exercise paginated Azure collection above Linux's per-argument size limit."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


@unittest.skipUnless(shutil.which("bash") and shutil.which("jq"), "requires bash and jq")
class AzureCollectorTest(unittest.TestCase):
    def run_collector(self, fail_second_page=False):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fake_curl = root / "curl"
            fake_curl.write_text("""#!/usr/bin/env python3
import json, os, pathlib, sys
args = sys.argv[1:]
url = args[-1]
if 'metadata/identity' in url:
    print(json.dumps({'access_token':'mock-managed-identity-token'}))
elif 'management.azure.com' in url:
    page = 2 if 'page=2' in url else 1
    if page == 2 and os.environ.get('FAIL_SECOND_PAGE') == 'true':
        sys.exit(22)
    print(json.dumps({'value':[
        {'id':f'/subscriptions/test/resourceGroups/group/providers/Test/type/resource-{page}-{n}',
         'name':f'resource-{page}-{n}', 'type':'Test/type', 'location':'eastus',
         'properties':{'secret':'must-not-be-published'}} for n in range(1500)],
        'nextLink':'https://management.azure.com/resources?page=2' if page == 1 else None}))
else:
    data = args[args.index('--data-binary') + 1]
    payload = pathlib.Path(data[1:]).read_text() if data.startswith('@') else data
    pathlib.Path(os.environ['CAPTURE_PATH']).write_text(payload)
    print('{}')
""", encoding="utf-8")
            fake_curl.chmod(0o700)
            capture = root / "capture.json"
            scratch = root / "scratch"
            scratch.mkdir()
            env = {**os.environ, "PATH": f"{root}{os.pathsep}{os.environ['PATH']}",
                   "TMPDIR": str(scratch), "CAPTURE_PATH": str(capture),
                   "FAIL_SECOND_PAGE": str(fail_second_page).lower(),
                   "PROJECT_INTELLIGENCE_URL": "https://knowledge.example",
                   "PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN": "mock-ingest-token",
                   "AZURE_SUBSCRIPTION_ID": "test", "PROJECT_INTELLIGENCE_CLOUD_PROVIDER": "azure"}
            script = Path(__file__).resolve().parents[1] / "scripts" / "collect-azure-knowledge.sh"
            result = subprocess.run(["bash", str(script)],
                                    env=env, capture_output=True, text=True, timeout=30)
            payload = json.loads(capture.read_text()) if capture.exists() else None
            return result, payload, list(scratch.iterdir())

    def test_large_paginated_inventory_is_sanitized_and_published_completely(self):
        result, payload, leftovers = self.run_collector()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(payload["metadata"]["resourceCount"], 3000)
        self.assertEqual(len({row["id"] for row in payload["facts"]}), 3000)
        self.assertEqual(payload["facts"][-1]["name"], "resource-2-1499")
        self.assertNotIn("must-not-be-published", json.dumps(payload))
        self.assertEqual(leftovers, [])

    def test_failed_page_does_not_publish_partial_inventory(self):
        result, payload, leftovers = self.run_collector(fail_second_page=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIsNone(payload)
        self.assertEqual(leftovers, [])


if __name__ == "__main__":
    unittest.main()
