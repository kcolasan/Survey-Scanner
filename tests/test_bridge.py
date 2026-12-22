"""The browser version's glue (bridge.py) on the made-up example form: rows, flags,
review corrections, roster, Excel export, and finding answer boxes on the blank form."""
import io
import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
import bridge  # noqa: E402
from example_form import BLANK_RUNS, FIXTURE, spec_text  # noqa: E402

SPEC = spec_text()


def load(pages):
    bridge.load_form(SPEC)
    bridge.set_state("{}", "{}", "{}", "")
    bridge.put_file("f00000000001", json.dumps({"name": "scans.pdf", "pages": len(pages)}))
    for i, raw in enumerate(pages):
        bridge.put_raw(f"f00000000001/{i}", raw if isinstance(raw, str) else json.dumps(raw))
    return json.loads(bridge.surveys_json())


def replayed():
    return [bridge.replay_fixture(json.dumps(p), i % 2 + 1) for i, p in enumerate(FIXTURE["pages"])]


class BridgeTest(unittest.TestCase):
    def setUp(self):
        bridge.load_form(SPEC)
        self.surveys = load(replayed())

    def test_rows_and_flags(self):
        a, b = self.surveys
        self.assertEqual((a["id"], b["id"]), (5521, 5530))
        self.assertEqual(a["row"]["Satisfaction"], 4)
        self.assertEqual(a["row"]["R_OtherText"], "Spouse made me")
        self.assertEqual({(f["var"], f["code"]) for f in b["flags"]},
                         {("Satisfaction", "double_mark"), ("Years", "out_of_range")})

    def test_review_edit_and_undo(self):
        b = self.surveys[1]
        vals = {v: {"sel": b["items"][v]["selection"]["selected"], "txt": b["items"][v]["selection"]["text"]}
                for v in ("RespID", "Satisfaction", "Recommend")}
        vals["Satisfaction"] = {"sel": ["2"], "txt": None}
        out = json.loads(bridge.save_page(b["key"], 1, json.dumps(vals), False))
        self.assertEqual(out["changed"], 1)
        b2 = json.loads(bridge.surveys_json())[1]
        self.assertEqual(b2["row"]["Satisfaction"], 2)
        self.assertTrue(all(f["resolved"] for f in b2["flags"] if f["var"] == "Satisfaction"))
        bridge.clear_override(b["key"], "Satisfaction")
        self.assertIsNone(json.loads(bridge.surveys_json())[1]["row"]["Satisfaction"])

    def test_roster_and_export(self):
        self.assertEqual(bridge.set_roster("ID\n5521\n9999"), 2)
        b = json.loads(bridge.surveys_json())[1]
        self.assertIn(("RespID", "id_not_on_roster"), {(f["var"], f["code"]) for f in b["flags"]})
        from openpyxl import load_workbook
        wb = load_workbook(io.BytesIO(bridge.export_xlsx()))
        self.assertEqual(wb["Data"].max_row, 3)

    def test_locally_read_handwriting_is_flagged_for_typing(self):
        # what the browser reader reports: marks, plus "something is written here"
        pages = [
            {"footer_page": 1, "footer_total": 2, "spec_page": 1, "items": {
                "RespID": {"text": "", "handwriting": True},
                "Satisfaction": {"marked": ["5"], "uncertain": []},
                "Recommend": {"marked": [], "uncertain": ["1"]}}},
            {"footer_page": 2, "footer_total": 2, "spec_page": 2, "items": {
                "Reasons": {"marked": ["1"], "uncertain": [], "write_in": "", "write_in_ink": True},
                "Years": {"text": "", "handwriting": False}}},
        ]
        s = load(pages)[0]
        codes = {(f["var"], f["code"]) for f in s["flags"]}
        self.assertIn(("RespID", "type_in"), codes)
        self.assertIn(("Reasons", "type_in"), codes)
        self.assertIn(("Recommend", "uncertain_mark"), codes)
        self.assertNotIn(("Years", "type_in"), codes)
        self.assertEqual(s["row"]["Satisfaction"], 5)
        # the reviewer types the ID: the flags on it are resolved
        out = json.loads(bridge.save_page(s["key"], 1, json.dumps({
            "RespID": {"sel": [], "txt": "5600"}, "Satisfaction": {"sel": ["5"]}, "Recommend": {"sel": ["1"]}}), False))
        self.assertEqual(out["changed"], 2)
        s2 = json.loads(bridge.surveys_json())[0]
        self.assertEqual(s2["id"], 5600)
        self.assertTrue(all(f["resolved"] for f in s2["flags"] if f["var"] in ("RespID", "Recommend")))

    def test_layout_from_blank_form(self):
        lay = json.loads(bridge.build_layout(json.dumps(BLANK_RUNS)))
        self.assertEqual(lay["problems"], [])
        boxes = {(b["var"], b["opt"]) for p in lay["pages"].values() for b in p["boxes"]}
        self.assertEqual(boxes, {("Satisfaction", str(i)) for i in range(1, 6)} |
                         {("Recommend", str(i)) for i in range(1, 4)} | {("Reasons", str(i)) for i in range(1, 4)})
        p1 = {b["opt"]: b for b in lay["pages"]["1"]["boxes"] if b["var"] == "Satisfaction"}
        self.assertLess(p1["4"]["x0"] - 300, 5)          # "Satisfied" is the right-hand column's first box
        zones = {(z["var"], z["role"]) for p in lay["pages"].values() for z in p["zones"]}
        self.assertEqual(zones, {("RespID", "text"), ("Reasons", "write_in"), ("Years", "text")})

    def test_spec_from_qsf_and_mapping(self):
        from example_form import MAPPING, QSF
        self.assertEqual(json.loads(bridge.build_spec(json.dumps(MAPPING), json.dumps(QSF))), json.loads(SPEC))


if __name__ == "__main__":
    unittest.main(verbosity=2)
