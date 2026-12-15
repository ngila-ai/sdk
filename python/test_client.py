import io
import unittest
from unittest.mock import patch

import ngila


class ClientHeadersTest(unittest.TestCase):
    @patch.object(ngila, "urlopen", side_effect=lambda *a, **kw: io.BytesIO(b"{}"))
    def test_api_requests_identify_the_sdk(self, send):
        client = ngila.NgilaClient(api_key="test")
        client.models()
        client.system_one(state="hello", questions={})
        client.system_one(state="<call>", questions={},
                          assets={"<call>": ngila.audio(b"test", format="mp3", prepare=False)})
        for call in send.call_args_list:
            self.assertEqual(call.args[0].get_header("User-agent"), "ngila-python")
