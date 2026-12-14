import unittest
from guard import guarded


class GuardTests(unittest.TestCase):
    def test_preserve(self):
        for source, candidate in [
            ("keep the menu. Leave mobile alone.", "Leave mobile alone."),
            ("do not send it", "Send it."),
            ("send it to Asha", "Send it to Aya."),
            ("no changes", "We need bread."),
            ("check src/File.ts", "Check src/file.ts."),
            ("invoice 2.50", "Invoice 250."),
            ("delete the file, actually no, rename it", "Delete the file."),
        ]:
            self.assertEqual(guarded(source, candidate, "local"), "local")

    def test_permit(self):
        self.assertEqual(guarded("uh, we was ready", "We were ready.", "local"), "We were ready.")
