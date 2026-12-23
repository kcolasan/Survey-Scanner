"""Checks for what the in-browser reader reports: questions read as blank are flagged,
empty backs of sheets are skipped, and a page with no questions is never reported missing."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))

import assemble  # noqa: E402
import formspec  # noqa: E402
import specbuilder  # noqa: E402
from resolve import resolve_item  # noqa: E402
from example_form import MAPPING, QSF  # noqa: E402


class ReaderFlags(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        d = Path(cls.tmp.name)
        (d / "survey.qsf").write_text(json.dumps(QSF))
        (d / "mapping.json").write_text(json.dumps(MAPPING))
        assert specbuilder.main([str(d)]) == 0
        cls.form = formspec.load_spec(str(d / "spec.json"))

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def item(self, kind):
        return next(it for it in self.form["items"].values() if it["kind"] == kind)

    def test_blank_single_and_multi_are_flagged(self):
        for kind in ("single", "multi"):
            it = self.item(kind)
            _, flags, _ = resolve_item(it, {"marked": [], "uncertain": [], "check_blank": True})
            self.assertIn("check_blank", [f["code"] for f in flags], kind)
            # without the reader asking for it (e.g. the local app), a blank stays quiet
            _, flags, _ = resolve_item(it, {"marked": [], "uncertain": []})
            self.assertNotIn("check_blank", [f["code"] for f in flags], kind)

    def test_blank_other_row_is_not_flagged(self):
        # an "Other - please specify" row: a single-select with a write-in line
        it = dict(self.item("single"), text_col="OtherText")
        _, flags, _ = resolve_item(it, {"marked": [], "uncertain": [], "check_blank": True, "write_in_ink": False})
        self.assertEqual([f["code"] for f in flags], [])
        _, flags, _ = resolve_item(it, {"marked": [], "uncertain": [], "check_blank": True, "write_in_ink": True})
        self.assertIn("type_in", [f["code"] for f in flags])

    def test_marked_answer_is_not_flagged_blank(self):
        it = self.item("single")
        opt = it["options"][0]["id"]
        _, flags, _ = resolve_item(it, {"marked": [opt], "uncertain": [], "check_blank": False})
        self.assertNotIn("check_blank", [f["code"] for f in flags])

    def test_blank_backs_are_skipped(self):
        raws = [{"spec_page": 1, "items": {}}, {"blank": True, "spec_page": None},
                {"spec_page": 2, "items": {}}, {"blank": True, "spec_page": None}]
        groups = assemble._split_pages({}, raws)
        self.assertEqual(len(groups), 1)
        self.assertEqual(sorted(groups[0]["pages"]), [1, 2])
        self.assertEqual(groups[0]["unreadable"], [])


if __name__ == "__main__":
    unittest.main()
