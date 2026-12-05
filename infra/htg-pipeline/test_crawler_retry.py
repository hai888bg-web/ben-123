import importlib.machinery
import importlib.util
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError
from email.message import Message

loader=importlib.machinery.SourceFileLoader("trang_video_research",str(Path(__file__).parent/"crawler"/"video-research"))
spec=importlib.util.spec_from_loader(loader.name,loader)
crawler=importlib.util.module_from_spec(spec)
loader.exec_module(crawler)


class CrawlerRetryTests(TestCase):
    def test_transient_errors_back_off_then_return(self):
        delays=[]
        def operation(remaining):
            if len(delays)<2:
                raise crawler.TransientRead("NETWORK_CONNECTION")
            return "ok"
        self.assertEqual(crawler.read_with_retry(operation,clock=lambda:sum(delays),sleep=delays.append),"ok")
        self.assertEqual(delays,[2,4])

    def test_rate_limit_honors_retry_after_and_budget(self):
        headers=Message()
        headers["Retry-After"]="12"
        error=crawler.classify_http(HTTPError("https://example.invalid",429,"Too Many Requests",headers,None))
        self.assertEqual(error.code,"RATE_LIMITED")
        self.assertEqual(error.retry_after,12)
        delays=[]
        with self.assertRaises(crawler.TransientRead):
            crawler.read_with_retry(lambda _:(_ for _ in ()).throw(error),budget=10,clock=lambda:sum(delays),sleep=delays.append)
        self.assertEqual(delays,[])

    def test_access_denial_does_not_retry(self):
        self.assertIsNone(crawler.classify_http(HTTPError("https://example.invalid",403,"Forbidden",Message(),None)))
        with patch.object(crawler.subprocess,"run",return_value=crawler.subprocess.CompletedProcess([],1,"","ERROR: sign in")) as run:
            result=crawler.yt_read(["yt-dlp"],"example")
            self.assertEqual(result.returncode,1)
            self.assertEqual(run.call_count,1)
