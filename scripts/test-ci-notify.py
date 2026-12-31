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
    def test_llm_base_url_normalization(self):
        normalize = m["normalize_llm_endpoint"]
        self.assertEqual(normalize("https://llm.invalid/v1"), "https://llm.invalid/v1/chat/completions")
        self.assertEqual(normalize("https://llm.invalid/custom/v1/"), "https://llm.invalid/custom/v1/chat/completions")
        self.assertEqual(normalize("https://llm.invalid"), "https://llm.invalid/v1/chat/completions")
        self.assertEqual(normalize("https://llm.invalid/v1/chat/completions"), "https://llm.invalid/v1/chat/completions")
        for url in ("http://llm.invalid", "https://llm.invalid/v1/responses", "https://llm.invalid/v1?key=x", "https://user:pass@llm.invalid/v1", "https://127.0.0.1/v1"):
            self.assertEqual(normalize(url), "")

    def test_responses_api_contract(self):
        import json
        normalize = m["normalize_llm_endpoint"]
        self.assertEqual(normalize("https://llm.invalid/v1", "responses"), "https://llm.invalid/v1/responses")
        self.assertEqual(normalize("https://llm.invalid/v1/responses", "responses"), "https://llm.invalid/v1/responses")
        self.assertEqual(normalize("https://llm.invalid/v1/chat/completions", "responses"), "https://llm.invalid/v1/responses")
        payload = {"status":"completed", "output":[{"type":"reasoning"}, {"type":"message", "content":[{"type":"output_text", "text":'{"summary":"原因","next_check":"检查","uncertainty":"待确认"}'}]}]}
        env = {"CI_NOTIFY_LLM_ENABLED":"true", "CI_NOTIFY_LLM_API_STYLE":"responses", "CI_NOTIFY_LLM_ENDPOINT":"https://llm.invalid/v1", "CI_NOTIFY_LLM_MODEL":"test", "CI_NOTIFY_LLM_API_KEY":"dummy"}
        with mock.patch.dict("os.environ",env), mock.patch("urllib.request.build_opener") as opener:
            opener.return_value.open.return_value.__enter__.return_value.read.return_value = json.dumps(payload).encode()
            result, _ = m["llm_triage"]({"cause":"synthetic"}, [], "")
            request = opener.return_value.open.call_args.args[0]
        body = json.loads(request.data)
        self.assertEqual(request.full_url,"https://llm.invalid/v1/responses")
        self.assertFalse(body["store"])
        self.assertIn("input",body)
        self.assertNotIn("messages",body)
        self.assertNotIn("temperature",body)
        self.assertEqual(result["summary"],"原因")

    def test_llm_http_forbidden_falls_back(self):
        import urllib.error
        env = {"CI_NOTIFY_LLM_ENABLED": "true", "CI_NOTIFY_LLM_ENDPOINT": "https://llm.invalid/v1", "CI_NOTIFY_LLM_MODEL": "test", "CI_NOTIFY_LLM_API_KEY": "dummy"}
        with mock.patch.dict("os.environ", env), mock.patch("urllib.request.build_opener") as opener:
            opener.return_value.open.side_effect = urllib.error.HTTPError("https://llm.invalid", 403, "Forbidden", None, None)
            answer, status = m["llm_triage"]({}, [], "")
        self.assertIsNone(answer)
        self.assertIn("HTTP 403", status)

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
    def test_distinct_same_step_failures(self):
        args=dict(product="KB",kind="verify",state="failed",repo="NipcatStudio/nipcat-kb",failed=[("verify",["Run unit tests"])])
        a=P(**args,log="FAIL: test_manifest_expected_sha\nAssertionError: revision mismatch")
        b=P(**args,log="FAIL: test_internal_index\nAssertionError: missing item")
        self.assertNotEqual(a.fingerprint,b.fingerprint)
        self.assertEqual(a.dedupe_scope,"incident")
    def test_distinct_job_identity(self):
        args=dict(product="KB",kind="verify",state="failed",repo="NipcatStudio/nipcat-kb",log="AssertionError: revision mismatch")
        a=P(**args,failed=[("verify-one",["test"])])
        b=P(**args,failed=[("verify-two",["test"])])
        self.assertNotEqual(a.fingerprint,b.fingerprint)
    def test_normalized_retry(self):
        args=dict(product="KB",kind="verify",state="failed",repo="NipcatStudio/nipcat-kb",failed=[("verify",["test"])])
        a=P(**args,run_id="1",log="2026-12-30T02:42:00Z AssertionError: revision mismatch run_id=123 50ms")
        b=P(**args,run_id="2",log="2026-12-30T02:43:00Z AssertionError: revision mismatch run_id=456 20ms")
        self.assertEqual(a.fingerprint,b.fingerprint)
    def test_incident_policy_recurs_after_recovery(self):
        cand=P("KB","verify","failed",repo="NipcatStudio/nipcat-kb",failed=[("verify",["test"])],log="AssertionError: revision mismatch")
        f=m["notification_eligible"]
        history=[{"episode_key":cand.episode_key,"status":"sent","fingerprint":cand.fingerprint,"at":10}]
        self.assertFalse(f(cand,history,20))
        other=P("KB","verify","failed",repo="NipcatStudio/nipcat-kb",failed=[("verify",["test"])],log="AssertionError: invalid records")
        self.assertTrue(f(other,history,20))
        green=P("KB","verify","complete",repo="NipcatStudio/nipcat-kb")
        self.assertFalse(f(green,history,25))
        history.append({"episode_key":green.episode_key,"status":"recovered","at":30})
        self.assertTrue(f(cand,history,40))
    def test_unknown_temporary_suppression(self):
        cand=P("KB","verify","failed",repo="NipcatStudio/nipcat-kb",failed=[("verify",["test"])],logs_unavailable=True)
        h=[{"episode_key":cand.episode_key,"status":"sent","fingerprint":cand.fingerprint,"at":10}]
        self.assertEqual(cand.dedupe_scope,"unknown-cooldown")
        self.assertFalse(m["notification_eligible"](cand,h,30))
        self.assertTrue(m["notification_eligible"](cand,h,1811))
    def test_release_retry_policy(self):
        orig=P("Orca","release","complete",tag="v1",repo="NipcatStudio/orca",release=([],[]))
        backfill=P("Orca","release","complete",tag="v1",repo="NipcatStudio/orca",run_id="99",release=([],[]))
        h=[{"episode_key":orig.episode_key,"status":"sent","fingerprint":orig.fingerprint,"at":10}]
        self.assertFalse(m["notification_eligible"](backfill,h,1000000))
if __name__ == "__main__": unittest.main()
