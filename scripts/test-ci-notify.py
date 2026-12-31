import runpy
from pathlib import Path
import unittest
from unittest import mock

m = runpy.run_path(str(Path(__file__).with_name("ci-notify.py")))
P = m["preview"]
C = m["classify"]
class NotifierTests(unittest.TestCase):
    def test_quota(self):
        p=P("KB","verify","failed",repo="NipcatStudio/nipcat-kb",run_id="52664874096",failed=[("verify",["upload-artifact"])],log="2026-12-30T02:42:00Z ##[error]Artifact storage quota has been hit.")
        self.assertTrue(p.candidate)
        self.assertIn("存储额度已满",p.body)
        self.assertIn("52664874096",p.body)
    def test_upload_log_404_unknown(self):
        p=P("T3 Code","release","failed",tag="v0.1.18-nipcat.10",repo="NipcatStudio/t3code",run_id="52662927823",failed=[("build",["Upload macOS assets"])],logs_unavailable=True)
        self.assertIn("具体根因未核实",p.body)
        self.assertNotIn("存储额度已满",p.body)
    def test_retry_pending(self):
        self.assertFalse(P("T3 Code","release","pending").candidate)
    def test_kb_success(self):
        self.assertFalse(P("KB","verify","complete").candidate)
    def test_no_asset_verification(self):
        self.assertFalse(P("T3 Code","release","complete",tag="v1").candidate)
    def test_complete(self):
        p=P("Orca","release","complete",tag="v1",repo="NipcatStudio/orca",release=(["修复错误"],[("a.exe","https://github.com/a"),("b.dmg","https://github.com/b")]))
        self.assertTrue(p.candidate)
        self.assertIn("Windows",p.body)
        self.assertEqual(p.fingerprint,P("Orca","release","complete",tag="v1",repo="NipcatStudio/orca",release=([],[])).fingerprint)
    def test_same_failure_retry(self):
        args=dict(product="KB",kind="verify",state="failed",repo="NipcatStudio/nipcat-kb",failed=[("verify",["test"])],log="AssertionError")
        self.assertEqual(P(run_id="1",**args).fingerprint,P(run_id="2",**args).fingerprint)
    def test_skip_command_evidence(self):
        self.assertEqual(C("2026-12-30T02:42:00Z \\x1b[36;1mecho artifact storage quota\\x1b[0m".replace("\\x1b","\x1b"))["category"],"未知")
    def test_heading_sanitized(self):
        address="foo"+"@"+"example.org"
        text=m["md"](address+" bearer abcdef [x]<x>")
        self.assertNotIn(address,text)
        self.assertNotIn("abcdef",text)
        self.assertIn("\\[x\\]",text)
    def test_llm_disabled(self):
        with mock.patch.dict("os.environ",{"CI_NOTIFY_LLM_ENABLED":"false"}):
            self.assertIsNone(m["llm_triage"]({},[],"")[0])
    def test_llm_mock(self):
        payload={"choices":[{"message":{"content":'{"summary":"配置缺失","next_check":"检查配置","uncertainty":"仅推断"}'}}]}
        import json
        env={"CI_NOTIFY_LLM_ENABLED":"true","CI_NOTIFY_LLM_ENDPOINT":"https://llm.invalid/v1/chat/completions","CI_NOTIFY_LLM_MODEL":"test","CI_NOTIFY_LLM_API_KEY":"dummy"}
        with mock.patch.dict("os.environ",env), mock.patch("urllib.request.build_opener") as opener:
            opener.return_value.open.return_value.__enter__.return_value.read.return_value=json.dumps(payload).encode()
            result,status=m["llm_triage"]({"cause":"未知"},[("verify",["test"])],"")
        self.assertEqual(result["summary"],"配置缺失")
        self.assertIn("已生成",status)
    def test_llm_invalid_config(self):
        with mock.patch.dict("os.environ",{"CI_NOTIFY_LLM_ENABLED":"true","CI_NOTIFY_LLM_ENDPOINT":"http://invalid","CI_NOTIFY_LLM_MODEL":"test","CI_NOTIFY_LLM_API_KEY":"dummy"}):
            self.assertIsNone(m["llm_triage"]({},[],"")[0])
if __name__ == "__main__": unittest.main()
