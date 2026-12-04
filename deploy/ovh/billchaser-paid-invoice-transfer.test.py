"""Synthetic integration test for the OVH-to-owner encrypted transfer."""

import base64
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


WRAPPER = Path(__file__).with_name("billchaser-paid-invoice-transfer.py")
PRODUCER = "billchaser-paid-invoice-report.py"
PRIVATE_FIXTURE = b'{"invoices":[{"test_marker":"SYNTHETIC PRIVATE ROW"}]}\n'
ORIGINAL_KEYS = b"# original grants\nssh-example existing-key original\n"
AGE, KEYGEN = [Path(arg).resolve(strict=True) for arg in sys.argv[1:]]
sys.argv[1:] = []


class TransferTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="billchaser-report-test-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / "home"
        self.home.mkdir(mode=0o700)
        (self.home / ".ssh").mkdir(mode=0o700)
        self.keys = self.home / ".ssh" / "authorized_keys"
        self.keys.write_bytes(ORIGINAL_KEYS)
        (self.root / ".release.lock").touch()
        identity = self.root / "identity"
        subprocess.run([KEYGEN, "-o", identity], stderr=subprocess.DEVNULL, check=True)
        self.identity = identity
        self.recipient = subprocess.check_output([KEYGEN, "-y", identity], text=True).strip()
        self.public = base64.b64encode(
            b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + os.urandom(32)
        ).decode("ascii")
        self.nonce = "0" * 24
        self.stage = self.root / f".billchaser-report-{self.nonce}"
        self.stage.mkdir(mode=0o700)
        self.wrapper = self.stage / WRAPPER.name
        shutil.copyfile(WRAPPER, self.wrapper)
        shutil.copyfile(AGE, self.stage / "age")
        (self.stage / "age").chmod(0o700)
        self.producer = self.stage / PRODUCER
        self.producer.write_text(
            "import os, sys\n"
            "assert len(sys.argv) == 1\n"
            "assert os.path.isfile('.release.lock')\n"
            "print('SYNTHETIC PRIVATE PRODUCER STDERR', file=sys.stderr)\n"
            f"sys.stdout.buffer.write({PRIVATE_FIXTURE!r})\n",
            encoding="utf-8",
        )

    def run_wrapper(self, action, *args, original=""):
        return subprocess.run(
            [sys.executable, "-I", self.wrapper, action, self.root, self.nonce, *args],
            env={**os.environ, "HOME": str(self.home), "SSH_ORIGINAL_COMMAND": original},
            capture_output=True, timeout=20,
        )

    def prepare(self):
        return self.run_wrapper("stage", self.recipient, self.public)

    def test_owner_decrypts_direct_download_and_confirms_only_matching_checksum(self):
        prepared = self.prepare()
        self.assertEqual(prepared.returncode, 0, prepared.stderr)
        self.assertEqual(prepared.stderr, b"")
        self.assertRegex(
            prepared.stdout,
            rb"\Aciphertext_sha256=[a-f0-9]{64}\nexpires_utc=[0-9T:\-]+Z\n\Z",
        )
        checksum_line, expiry_line = prepared.stdout.decode("ascii").strip().splitlines()
        checksum = checksum_line.split("=")[1]
        expires = dt.datetime.fromisoformat(expiry_line.split("=")[1].replace("Z", "+00:00"))
        ttl = expires - dt.datetime.now(dt.timezone.utc)
        self.assertTrue(dt.timedelta(minutes=14) < ttl <= dt.timedelta(minutes=15))
        authorized = self.keys.read_bytes()
        self.assertTrue(authorized.startswith(ORIGINAL_KEYS))
        self.assertIn(
            f'restrict,expiry-time="{expires:%Y%m%d%H%M%SZ}",command="/usr/bin/timeout '.encode(),
            authorized,
        )
        self.assertIn(f'ssh-ed25519 {self.public} billchaser-paid-report-{self.nonce}\n'.encode(), authorized)

        for refused in ("sh", "confirm:" + "a" * 64, "download /etc/passwd"):
            result = self.run_wrapper("transfer", original=refused)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"")
            self.assertEqual(self.keys.read_bytes(), authorized)
        download = self.run_wrapper("transfer", original="download")
        self.assertEqual(download.returncode, 0, download.stderr)
        self.assertEqual(hashlib.sha256(download.stdout).hexdigest(), checksum)
        self.assertNotIn(PRIVATE_FIXTURE, download.stdout)
        decrypted = subprocess.check_output(
            [AGE, "--decrypt", "--identity", self.identity], input=download.stdout
        )
        self.assertEqual(json.loads(decrypted), json.loads(PRIVATE_FIXTURE))
        confirmed = self.run_wrapper("transfer", original=f"confirm:{checksum}")
        self.assertEqual(confirmed.returncode, 0, confirmed.stderr)
        self.assertEqual(confirmed.stdout, b"")
        self.assertEqual(self.keys.read_bytes(), ORIGINAL_KEYS)
        self.assertFalse(self.stage.exists())

    def test_invalid_or_failing_report_never_grants_owner_key_or_displays_report(self):
        self.producer.write_text(
            "import sys; print('SYNTHETIC PRIVATE REPORT', flush=True); "
            "raise RuntimeError('SYNTHETIC PRIVATE FAILURE')\n",
            encoding="utf-8",
        )
        failed = self.prepare()
        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(failed.stdout, b"")
        self.assertNotIn(b"SYNTHETIC", failed.stderr)
        self.assertEqual(self.keys.read_bytes(), ORIGINAL_KEYS)
        self.assertFalse((self.stage / "report.age").exists())
        self.assertEqual(self.run_wrapper("cleanup").returncode, 0)
        self.assertFalse(self.stage.exists())

    def test_oversized_report_never_grants_owner_key(self):
        self.producer.write_text(
            'print(\'{"synthetic":"\' + "a" * (33 * 1024 * 1024) + \'"}\')\n',
            encoding="utf-8",
        )
        failed = self.prepare()
        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(failed.stdout, b"")
        self.assertEqual(self.keys.read_bytes(), ORIGINAL_KEYS)
        self.assertFalse((self.stage / "report.age").exists())

    def test_expired_grant_denies_existing_session_and_can_be_cleaned(self):
        prepared = self.prepare()
        self.assertEqual(prepared.returncode, 0, prepared.stderr)
        manifest = self.stage / "report.json"
        record = json.loads(manifest.read_bytes())
        manifest.write_text(json.dumps(dict(record, expires_unix=0)), encoding="ascii")
        refused = self.run_wrapper("transfer", original="download")
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(refused.stdout, b"")
        if self.stage.exists():
            self.run_wrapper("expire")  # The detached timer can win this race.
        self.assertEqual(self.keys.read_bytes(), ORIGINAL_KEYS)
        self.assertFalse(self.stage.exists())


if __name__ == "__main__":
    os.umask(0o077)
    unittest.main()
