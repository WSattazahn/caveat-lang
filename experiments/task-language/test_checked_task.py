import hashlib
import tempfile
import unittest
from pathlib import Path

from checked_task import checked_component, read_utf8, verify_task_binding


class BindingTests(unittest.TestCase):
    def setUp(self):
        self.source = "synthetic program"
        self.component = b"synthetic component"
        self.record = dict(schema="caveat-experimental-task-binding/1", status="built",
                           abilities=[], taskSha256="0"*64, agent="judge",
                           programSha256=hashlib.sha256(self.source.encode()).hexdigest(),
                           componentSha256=hashlib.sha256(self.component).hexdigest())

    def test_verified_binding_and_all_three_mismatches(self):
        verify_task_binding(self.record, self.source, "judge", self.component)
        for source, agent, component, mismatch in [
            (self.source + "\n", "judge", self.component, "program"),
            (self.source, "reviewer", self.component, "agent"),
            (self.source, "judge", b"other bytes", "component"),
        ]:
            with self.subTest(mismatch=mismatch), self.assertRaisesRegex(ValueError, mismatch + " mismatch"):
                verify_task_binding(self.record, source, agent, component)

    def test_no_binding_no_component(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "task.wasm"
            file.write_bytes(self.component)
            with self.assertRaises(FileNotFoundError):
                checked_component(file, self.source, "judge")

    def test_utf8_errors_name_the_file_and_preserve_good_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "refund.cav"
            original = "# café\r\n".encode("utf-8")
            file.write_bytes(original)
            self.assertEqual(read_utf8(file).encode("utf-8"), original)
            file.write_bytes(original + b"# \xe9\n")
            with self.assertRaisesRegex(ValueError, r"^Invalid UTF-8 in refund\.cav$"):
                read_utf8(file)


if __name__ == "__main__":
    unittest.main()
