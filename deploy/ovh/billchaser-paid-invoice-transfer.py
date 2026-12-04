#!/usr/bin/env python3
"""Stage one encrypted report for a checksum-confirmed direct owner download."""

import datetime as dt
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import resource
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time


WRAPPER = "billchaser-paid-invoice-transfer.py"
PRODUCER = "billchaser-paid-invoice-report.py"
NONCE = re.compile(r"[0-9a-f]{24}")
SHA256 = re.compile(r"[0-9a-f]{64}")
RECIPIENT = re.compile(r"age1[0-9a-z]{58}")
ED25519 = re.compile(r"AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}")
MAX_REPORT_BYTES = 32 * 1024 * 1024
STAGE_TTL_SECONDS = 15 * 60


def require(condition):
    if not condition:
        raise ValueError("Transfer request was refused.")


def protected(path, *, directory=False):
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    require(expected(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o022)
    return info


def change_keys(nonce, extra=None):
    directory = Path.home() / ".ssh"
    protected(directory, directory=True)
    keys = directory / "authorized_keys"
    marker = f" billchaser-paid-report-{nonce}".encode("ascii")
    # Use the same exclusive lock as the separate owner backup transfer.
    lock = directory / ".accountpulse-owner-copy.lock"
    with os.fdopen(os.open(lock, os.O_NOFOLLOW | os.O_CREAT | os.O_RDWR, 0o600), "r+") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        previous = protected(keys)
        limit = 131072
        require(previous.st_size <= limit)
        with os.fdopen(os.open(keys, os.O_NOFOLLOW | os.O_RDONLY), "rb") as source:
            original = source.read(limit + 1)
        require(len(original) <= limit)
        lines = original.splitlines(keepends=True)
        matching = [line for line in lines if line.startswith(b"restrict,expiry-time=")
                    and line.rstrip(b"\r\n").endswith(marker)]
        if extra is not None:
            require(not matching)
            separator = b"\n" if original and not original.endswith(b"\n") else b""
            updated = original + separator + extra
        else:
            require(len(matching) <= 1)
            if not matching:
                return
            updated = b"".join(line for line in lines if line not in matching)
        fd, name = tempfile.mkstemp(prefix=".billchaser-report-keys-", dir=directory)
        try:
            with os.fdopen(fd, "wb") as target:
                os.fchmod(target.fileno(), stat.S_IMODE(previous.st_mode))
                target.write(updated)
                target.flush()
                os.fsync(target.fileno())
            current = protected(keys)
            require((current.st_ino, current.st_mtime_ns, current.st_size) ==
                    (previous.st_ino, previous.st_mtime_ns, previous.st_size))
            os.replace(name, keys)
        finally:
            Path(name).unlink(missing_ok=True)


def cleanup(stage, nonce):
    change_keys(nonce)
    for name in ("report.age", "report.json", WRAPPER, PRODUCER, "age"):
        (stage / name).unlink(missing_ok=True)
    try:
        stage.rmdir()
    except FileNotFoundError:
        pass


def produce(root, stage):
    deadline = time.monotonic() + 120
    data = bytearray()
    child = subprocess.Popen(
        ["/usr/bin/python3", "-I", str(stage / PRODUCER)], cwd=root,
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    try:
        with child.stdout, selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                require(remaining > 0 and selector.select(remaining))
                block = os.read(child.stdout.fileno(), min(65536, MAX_REPORT_BYTES + 1 - len(data)))
                if not block:
                    break
                data.extend(block)
                require(len(data) <= MAX_REPORT_BYTES)
        remaining = deadline - time.monotonic()
        require(remaining > 0 and child.wait(timeout=remaining) == 0)
    finally:
        if child.returncode is None:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
    require(isinstance(json.loads(data.decode("utf-8")), dict))
    return data


def stage_report(root, stage, nonce, recipient, ssh_public):
    require(RECIPIENT.fullmatch(recipient) and ED25519.fullmatch(ssh_public))
    for name in ("age", WRAPPER, PRODUCER):
        protected(stage / name)
    require(shutil.disk_usage(stage).free >= MAX_REPORT_BYTES + 16 * 1024 * 1024)
    lock = os.open(root / ".release.lock", os.O_NOFOLLOW | os.O_RDONLY)
    with os.fdopen(lock, "rb") as guard:
        require(stat.S_ISREG(os.fstat(guard.fileno()).st_mode))
        fcntl.flock(guard, fcntl.LOCK_SH | fcntl.LOCK_NB)
        report = produce(root, stage)
    encrypted = stage / "report.age"
    with encrypted.open("xb") as target:
        try:
            subprocess.run([str(stage / "age"), "--encrypt", "--recipient", recipient],
                           input=report, stdout=target, stderr=subprocess.DEVNULL,
                           check=True, timeout=40)
        except (OSError, subprocess.SubprocessError):
            encrypted.unlink(missing_ok=True)
            raise
    del report
    checksum = hashlib.sha256()
    with encrypted.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            checksum.update(block)
    digest = checksum.hexdigest()
    expires_unix = int(time.time()) + STAGE_TTL_SECONDS
    expires = dt.datetime.fromtimestamp(expires_unix, dt.timezone.utc)
    with (stage / "report.json").open("x", encoding="ascii") as manifest:
        json.dump({"sha256": digest, "expires_unix": expires_unix}, manifest)
    subprocess.Popen(
        ["/usr/bin/python3", "-I", str(stage / WRAPPER), "expire", str(root), nonce],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    forced = f"/usr/bin/timeout 120 /usr/bin/python3 -I {stage}/{WRAPPER} transfer {root} {nonce}"
    line = (f'restrict,expiry-time="{expires:%Y%m%d%H%M%SZ}",command="{forced}" '
            f"ssh-ed25519 {ssh_public} billchaser-paid-report-{nonce}\n")
    change_keys(nonce, line.encode("ascii"))
    print(f"ciphertext_sha256={digest}")
    print(f"expires_utc={expires:%Y-%m-%dT%H:%M:%SZ}")


def load_manifest(stage):
    path = stage / "report.json"
    require(protected(path).st_size <= 256)
    record = json.loads(path.read_bytes())
    require(isinstance(record, dict) and SHA256.fullmatch(record.get("sha256", ""))
            and type(record.get("expires_unix")) is int)
    return record["sha256"], record["expires_unix"]


def transfer(stage, nonce):
    requested = os.environ.get("SSH_ORIGINAL_COMMAND", "")
    checksum, expires_unix = load_manifest(stage)
    require(time.time() < expires_unix)
    if requested == "download":
        path = stage / "report.age"
        protected(path)
        with os.fdopen(os.open(path, os.O_NOFOLLOW | os.O_RDONLY), "rb") as source:
            shutil.copyfileobj(source, sys.stdout.buffer)
        sys.stdout.buffer.flush()
        return
    action, _, supplied = requested.partition(":")
    require(action == "confirm" and SHA256.fullmatch(supplied) and hmac.compare_digest(checksum, supplied))
    cleanup(stage, nonce)


def expire(stage, nonce):
    # Poll so confirmation normally removes the detached expiry process quickly.
    try:
        _, expires_unix = load_manifest(stage)
        while stage.is_dir() and time.time() < expires_unix:
            time.sleep(min(5, max(0, expires_unix - time.time())))
        if stage.is_dir():
            cleanup(stage, nonce)
    except FileNotFoundError:
        pass  # Confirm or explicit cleanup completed concurrently.


def main():
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    mode, root_name, nonce, *arguments = sys.argv[1:]
    require(NONCE.fullmatch(nonce) and re.fullmatch(r"/[A-Za-z0-9._/-]+", root_name))
    root = Path(root_name).resolve(strict=True)
    require(str(root) == root_name)
    stage = root / f".billchaser-report-{nonce}"
    require(stat.S_IMODE(protected(stage, directory=True).st_mode) == 0o700)
    require(Path(__file__).resolve() == stage / WRAPPER)
    if mode == "stage" and len(arguments) == 2:
        stage_report(root, stage, nonce, *arguments)
    elif mode == "transfer" and not arguments:
        transfer(stage, nonce)
    elif mode == "cleanup" and not arguments:
        cleanup(stage, nonce)
    elif mode == "expire" and not arguments:
        expire(stage, nonce)
    else:
        raise ValueError("Transfer request was refused.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError, RecursionError):
        print("The encrypted report operation could not complete.", file=sys.stderr)
        raise SystemExit(1) from None
