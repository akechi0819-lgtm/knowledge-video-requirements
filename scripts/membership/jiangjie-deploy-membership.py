#!/usr/bin/python3 -I
"""Install a verified membership release from standard input."""
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

RUNTIME = Path('/opt/jiangjie-membership-beta')
BACKUPS = Path('/var/backups')
LOCK = '/run/lock/jiangjie-deploy-membership.lock'
NODE = '/opt/jiangjie-preview/node'
SYSTEMCTL = '/usr/bin/systemctl'
SERVICE = 'jiangjie-membership-beta'
LIMIT = 1024 * 1024
SOURCES = ('server.mjs', 'billing.mjs', 'monthly.mjs', 'alipay.mjs', 'payment-orders.mjs', 'payment-http.mjs')
PACKAGES = ('package.json', 'package-lock.json')
NAMES = set(SOURCES + PACKAGES)
BASE = 'https://jiangjie.gingers.cloud/desktop-membership'
ORIGIN = 'https://jiangjie.gingers.cloud'


def read_release(stream):
    header = stream.readline(66)
    if not re.fullmatch(rb'[0-9a-f]{64}\n', header):
        raise ValueError('expected lowercase SHA-256 followed by newline')
    data = stream.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError('ZIP exceeds 1 MiB')
    if hashlib.sha256(data).hexdigest().encode() != header[:-1]:
        raise ValueError('ZIP SHA-256 mismatch')
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        names = [entry.filename for entry in entries]
        if len(names) != len(NAMES) or set(names) != NAMES:
            raise ValueError('ZIP must contain exactly the eight expected flat files')
        if sum(entry.file_size for entry in entries) > LIMIT:
            raise ValueError('uncompressed ZIP exceeds 1 MiB')
        files = {entry.filename: archive.read(entry) for entry in entries}
    for name in PACKAGES:
        if files[name] != (RUNTIME / name).read_bytes():
            raise ValueError(f'{name} differs from installed dependencies')
    return files


def restart():
    subprocess.run([SYSTEMCTL, 'restart', SERVICE], check=True)


def request(path, method='GET', data=None, extra_headers=None):
    headers = {'Origin': ORIGIN}
    if extra_headers:
        headers.update(extra_headers)
    if data is not None:
        headers['Content-Type'] = 'application/json'
        data = json.dumps(data).encode()
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    for attempt in range(5):
        try:
            response = urllib.request.urlopen(req, timeout=10)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            status, body = response.status, response.read()
        if status not in (502, 503) or attempt == 4:
            return status, body
        time.sleep(1)


def expect(path, status, code=None, method='GET', data=None, extra_headers=None):
    actual, body = request(path, method, data, extra_headers)
    if actual != status:
        raise RuntimeError(f'smoke {path}: expected HTTP {status}, got {actual}')
    if code is not None:
        try:
            result = json.loads(body)
        except (ValueError, UnicodeDecodeError) as exc:
            raise RuntimeError(f'smoke {path}: invalid JSON') from exc
        if not isinstance(result, dict) or result.get('error') != code:
            raise RuntimeError(f'smoke {path}: expected error {code}')


def smoke():
    expect('/api/member', 401, 'unauthorized')
    expect('/api/auth/sign-up/email', 400, 'invalid_email', 'POST', {})
    expect('/api/auth/sign-up/email', 403, 'invite_invalid', 'POST', {}, {'X-Invite-Code': 'bad-code'})
    expect('/payment/return', 200)


def replace_bytes(name, contents, metadata):
    fd, path = tempfile.mkstemp(prefix='.membership-deploy-', suffix='.mjs', dir=RUNTIME)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(contents)
            os.fchown(stream.fileno(), metadata.st_uid, metadata.st_gid)
            os.fchmod(stream.fileno(), metadata.st_mode & 0o7777)
        os.replace(path, RUNTIME / name)
    finally:
        if os.path.exists(path):
            os.unlink(path)


def deploy(files):
    unit_user = subprocess.run([SYSTEMCTL, 'show', '-p', 'User', '--value', SERVICE],
                               check=True, capture_output=True, text=True).stdout.strip()
    if unit_user != SERVICE:
        raise RuntimeError('membership service is not configured with the dedicated user')
    with tempfile.TemporaryDirectory(prefix='jiangjie-membership-check-') as check_dir:
        for name in SOURCES:
            path = Path(check_dir) / name
            path.write_bytes(files[name])
            subprocess.run([NODE, '--check', str(path)], check=True)
    changed = [name for name in SOURCES if (RUNTIME / name).read_bytes() != files[name]]
    if not changed:
        smoke()
        return 'unchanged; smoke passed'
    backup_path = Path(tempfile.mkdtemp(prefix='jiangjie-membership-', dir=BACKUPS))
    os.chmod(backup_path, 0o700)
    cleanup = True
    try:
        metadata = {}
        for name in changed:
            source = RUNTIME / name
            metadata[name] = source.stat()
            shutil.copyfile(source, backup_path / name)
        replaced = []
        try:
            for name in changed:
                replace_bytes(name, files[name], metadata[name])
                replaced.append(name)
            restart()
            smoke()
        except Exception as failure:
            try:
                for name in replaced:
                    replace_bytes(name, (backup_path / name).read_bytes(), metadata[name])
                if replaced:
                    restart()
            except Exception as rollback_failure:
                cleanup = False
                raise RuntimeError(f'deployment failed: {failure}; rollback failed: {rollback_failure}; backup retained at {backup_path}') from rollback_failure
            raise RuntimeError(f'deployment failed; previous files restored: {failure}') from failure
    finally:
        if cleanup:
            shutil.rmtree(backup_path)
    return 'deployed; smoke passed'


def main():
    if len(sys.argv) != 1:
        print('error: no arguments accepted', file=sys.stderr)
        return 2
    try:
        with open(LOCK, 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            files = read_release(sys.stdin.buffer)
            print(deploy(files))
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile, subprocess.SubprocessError) as exc:
        print(f'error: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
