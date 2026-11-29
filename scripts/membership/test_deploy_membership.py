import hashlib
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location('helper', Path(__file__).with_name('jiangjie-deploy-membership.py'))
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)


class HelperTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.runtime = root / 'runtime'
        self.runtime.mkdir()
        self.backup = root / 'backups'
        self.backup.mkdir()
        self.files = {name: ('old ' + name).encode() for name in h.NAMES}
        for name, contents in self.files.items():
            (self.runtime / name).write_bytes(contents)
        self.patchers = [patch.object(h, 'RUNTIME', self.runtime), patch.object(h, 'BACKUPS', self.backup)]
        for p in self.patchers:
            p.start()
            self.addCleanup(p.stop)

    def payload(self, files=None, duplicate=False):
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w') as z:
            for name, contents in (files or self.files).items():
                z.writestr(name, contents)
            if duplicate:
                z.writestr('server.mjs', b'extra')
        data = out.getvalue()
        return io.BytesIO(hashlib.sha256(data).hexdigest().encode() + b'\n' + data)

    def test_validation(self):
        self.assertEqual(h.read_release(self.payload()), self.files)
        with self.assertRaises(ValueError):
            h.read_release(io.BytesIO(b'0' * 64 + b'\ninvalid'))
        with self.assertWarns(UserWarning), self.assertRaises(ValueError):
            h.read_release(self.payload(duplicate=True))
        files = dict(self.files, **{'package.json': b'different'})
        with self.assertRaises(ValueError):
            h.read_release(self.payload(files))
        files = dict(self.files, **{'server.mjs': b'x' * (h.LIMIT + 1)})
        with self.assertRaises(ValueError):
            h.read_release(self.payload(files))

    @patch.object(h, 'smoke')
    @patch.object(h, 'restart')
    @patch.object(h.subprocess, 'run')
    def test_unchanged_and_rollback(self, run, restart, smoke):
        run.return_value.stdout = h.SERVICE + '\n'
        self.assertIn('unchanged', h.deploy(self.files))
        restart.assert_not_called()
        smoke.assert_called_once()
        changed = dict(self.files, **{'server.mjs': b'new code'})
        smoke.side_effect = RuntimeError('smoke failed')
        with self.assertRaisesRegex(RuntimeError, 'previous files restored'):
            h.deploy(changed)
        self.assertEqual((self.runtime / 'server.mjs').read_bytes(), self.files['server.mjs'])
        self.assertEqual(restart.call_count, 2)
        self.assertEqual(list(self.backup.iterdir()), [])

    @patch.object(h.subprocess, 'run')
    def test_refuse_wrong_service_user(self, run):
        run.return_value.stdout = 'root\n'
        with self.assertRaisesRegex(RuntimeError, 'dedicated user'):
            h.deploy(self.files)


if __name__ == '__main__':
    unittest.main()
