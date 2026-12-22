"""Exercises ClaudeExtractor against a local fake of the Messages API.
Checks request shape, structured-output parsing, retry on 429, and no-retry on 401.
(It cannot say anything about how accurately the real model reads a scan.)"""
import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))
import extractor  # noqa: E402
import formspec  # noqa: E402
from example_form import build_form_dir  # noqa: E402
import tempfile  # noqa: E402

_TMP = tempfile.TemporaryDirectory()
FORM = formspec.load_spec(str(build_form_dir(Path(_TMP.name))))
SEEN = []
SCRIPT = []   # list of (status, body) to return, in order


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        SEEN.append({"path": self.path, "headers": dict(self.headers), "body": body})
        status, payload = SCRIPT.pop(0)
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def tool_reply(inp, stop="end_turn"):
    return 200, {"stop_reason": stop, "content": [{"type": "thinking", "thinking": ""},
                                                   {"type": "text", "text": json.dumps(inp)}]}


def schema_of(body):
    return body["output_config"]["format"]["schema"]


class T(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        from PIL import Image
        cls.img = str(HERE / "_blank.jpg")
        Image.new("RGB", (900, 1200), "white").save(cls.img)
        cls.ex = extractor.ClaudeExtractor(
            FORM, api_key="test-key", model="claude-sonnet-5-5",
            base_url=f"http://127.0.0.1:{cls.srv.server_port}", max_tries=3)
        extractor.time.sleep = lambda s: None      # no real waiting in tests

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        Path(cls.img).unlink(missing_ok=True)

    def setUp(self):
        SEEN.clear()
        SCRIPT.clear()

    def test_request_and_parse(self):
        SCRIPT.append(tool_reply({
            "footer_page_number": 1, "footer_page_total": 2,
            "items": {"RespID": {"text": "5521"}, "Recommend": {"marked": ["2"]},
                      "Satisfaction": {"marked": ["4"], "uncertain": ["99"]},
                      "Years": {"text": "3"}}}))
        out = self.ex.extract(self.img, 1)
        req = SEEN[0]
        self.assertEqual(req["path"], "/v1/messages")
        self.assertEqual(req["headers"]["x-api-key"], "test-key")
        self.assertEqual(req["headers"]["anthropic-version"], "2023-06-01")
        b = req["body"]
        self.assertNotIn("tool_choice", b)
        self.assertEqual(b["output_config"]["format"]["type"], "json_schema")
        self.assertEqual(b["output_config"]["effort"], "medium")
        self.assertEqual(b["messages"][0]["content"][0]["source"]["media_type"], "image/jpeg")
        text = b["messages"][0]["content"][1]["text"]
        self.assertIn("Very satisfied", text)
        self.assertIn("paper question 2", text)
        props = schema_of(b)["properties"]["items"]["properties"]
        self.assertEqual(set(props), {"RespID", "Satisfaction", "Recommend"})
        self.assertEqual(props["Satisfaction"]["properties"]["marked"]["items"]["enum"],
                         [str(i) for i in range(1, 6)])
        self.assertEqual(out["footer_page"], 1)
        self.assertEqual(set(out["items"]), {"RespID", "Satisfaction", "Recommend"})  # item from page 2 dropped

    def test_retries_on_429_then_succeeds(self):
        SCRIPT.extend([(429, {"error": "rate"}), tool_reply({"footer_page_number": 2, "items": {}})])
        out = self.ex.extract(self.img, 2)
        self.assertEqual(len(SEEN), 2)
        self.assertEqual(out["footer_page"], 2)

    def test_auth_error_not_retried(self):
        SCRIPT.append((401, {"error": "bad key"}))
        with self.assertRaises(extractor.ExtractionError):
            self.ex.extract(self.img, 2)
        self.assertEqual(len(SEEN), 1)

    def test_gives_up_after_max_tries(self):
        SCRIPT.extend([(529, {"error": "overloaded"})] * 3)
        with self.assertRaises(extractor.ExtractionError):
            self.ex.extract(self.img, 2)
        self.assertEqual(len(SEEN), 3)

    def test_schema_objects_closed(self):
        def walk(node):
            if isinstance(node, dict):
                if node.get("type") == "object":
                    self.assertIs(node.get("additionalProperties"), False)
                for v in node.values():
                    walk(v)
            elif isinstance(node, list):
                for v in node:
                    walk(v)
        for p in range(1, FORM["total_pages"] + 1):
            walk(extractor.page_schema(FORM, p))

    def test_schema_failure_retried(self):
        SCRIPT.extend([tool_reply({}, stop="schema_enforcement_failed"),
                       tool_reply({"footer_page_number": 2, "items": {}})])
        out = self.ex.extract(self.img, 2)
        self.assertEqual(len(SEEN), 2)
        self.assertEqual(out["footer_page"], 2)

    def test_refusal_not_retried(self):
        SCRIPT.append(tool_reply({}, stop="refusal"))
        with self.assertRaises(extractor.ExtractionError):
            self.ex.extract(self.img, 2)
        self.assertEqual(len(SEEN), 1)

    def test_no_name_check_unless_the_form_asks(self):
        SCRIPT.append(tool_reply({"footer_page_number": 1, "items": {}}))
        self.ex.extract(self.img, 1)
        self.assertNotIn("legible_name_present", schema_of(SEEN[0]["body"])["properties"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
