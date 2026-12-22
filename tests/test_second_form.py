"""Proves the engine is not tied to one survey: build a tiny made-up survey
(2 pages, no consent question, no site logic, different ID item) from a QSF + mapping.json
and run it through spec building, extraction prompts, assembly and export."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

import assemble  # noqa: E402
import export  # noqa: E402
import extractor  # noqa: E402
import formspec  # noqa: E402
import pipeline  # noqa: E402
import specbuilder  # noqa: E402
from store import Store  # noqa: E402


from example_form import FIXTURE, MAPPING, QSF  # noqa: E402


class SecondForm(unittest.TestCase):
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

    def test_spec(self):
        f = self.form
        self.assertEqual(f["total_pages"], 2)
        self.assertEqual(f["pages"], {1: ["RespID", "Satisfaction", "Recommend"], 2: ["Reasons", "Years"]})
        self.assertEqual([o["code"] for o in f["items"]["Recommend"]["options"]], [1, 0, 99])

    def test_prompt_is_generic(self):
        text = extractor.page_prompt(self.form, 2)
        self.assertIn("Workshop Feedback 2027", text)
        self.assertIn("p. X/2", text)
        self.assertNotIn("legible_name_present", json.dumps(extractor.page_schema(self.form, 1)))

    def test_end_to_end(self):
        from PIL import Image
        d = Path(self.tmp.name)
        ims = [Image.new("RGB", (200, 260), "white") for _ in range(4)]
        ims[0].save(d / "s.pdf", save_all=True, append_images=ims[1:])
        (d / "fx.json").write_text(json.dumps(FIXTURE))
        store = Store(str(d / "data"))
        r = pipeline.Runner(store, extractor.MockExtractor(self.form, d / "fx.json"), {"dpi": 30, "workers": 2})
        r.start([str(d / "s.pdf")]); r.wait()
        self.assertEqual(r.status["errors"], [])
        sv = assemble.build_surveys(self.form, store)
        self.assertEqual([s["id"] for s in sv], [5521, 5530])
        a, b = sv
        self.assertEqual(a["row"], {"RespID": 5521, "Satisfaction": 4, "Recommend": 99, "R_Learn": 1,
                                    "R_Network": 0, "R_Other": 1, "R_OtherText": "Spouse made me", "Years": 7})
        self.assertEqual(a["status"], "clean")
        # second respondent: double mark, blank multi, out-of-range years
        self.assertIsNone(b["row"]["Satisfaction"])
        self.assertTrue(all(b["row"][c] is None for c in ("R_Learn", "R_Network", "R_Other")))
        codes = {(f["var"], f["code"]) for f in b["flags"]}
        self.assertEqual(codes, {("Satisfaction", "double_mark"), ("Years", "out_of_range")})
        self.assertIsNone(a["consent"])                       # no consent question on this form
        from openpyxl import load_workbook
        ws = load_workbook(export.build_workbook(sv, self.form))["Data"]
        self.assertEqual([c.value for c in ws[1]], MAPPING["output_columns"])

    def test_spec_validation_catches_mistakes(self):
        bad = json.loads(json.dumps(self.form))
        bad["pages"] = {int(k): v for k, v in bad["pages"].items()}
        bad["columns"] = bad["columns"] + ["Typo"]
        bad["columns"].remove("Years")
        errs = formspec.validate_spec(bad)
        self.assertTrue(any("Typo" in e for e in errs))
        self.assertTrue(any("Years" in e and "not listed" in e for e in errs))

    def test_mapping_errors_are_reported(self):
        m = json.loads(json.dumps(MAPPING))
        m["items"][3]["columns"] = ["only", "two"]
        with self.assertRaises(ValueError):
            specbuilder.build_spec(m, str(Path(self.tmp.name) / "survey.qsf"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
