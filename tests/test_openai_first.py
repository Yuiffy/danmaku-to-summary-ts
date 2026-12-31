import io
import sys
import unittest
from pathlib import Path
from unittest.mock import patch, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src" / "scripts"))
import openai_first as router


class RouteTests(unittest.TestCase):
    @patch.object(router, "primary_key", return_value="primary")
    def test_upload_and_fallback(self, key):
        stream = io.BytesIO(b"example")
        calls = []

        def post(url, **kwargs):
            calls.append((url, kwargs["headers"]["Authorization"], stream.read()))
            return Mock(status_code=429 if len(calls) == 1 else 200)

        url = "http://localhost/v1/images/edits"
        with patch.object(router.requests, "post", side_effect=post):
            router.model_post(url, headers={"Authorization": "Bearer old"}, timeout=1,
                              data={"model": "gpt-image-2"}, files=[("image[]", ("a", stream, "image/png"))])
        self.assertEqual(calls, [("https://api.openai.com/v1/images/edits", "Bearer primary", b"example"),
                                 (url, "Bearer old", b"example")])

    def test_parameters(self):
        body = {"model": "gpt-6-luna", "max_tokens": 64, "thinking": {}, "temperature": 1}
        self.assertEqual(router.official_payload(body), {"model": "gpt-6-luna", "max_completion_tokens": 64})
        self.assertIn("max_tokens", body)
