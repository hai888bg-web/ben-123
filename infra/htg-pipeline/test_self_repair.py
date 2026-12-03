"""Kiểm thử bộ tự sửa lỗi. Không mạng thật, không đụng dữ liệu thật."""
import email.utils
import json
import pathlib
import sys
import tempfile
import time
import unittest
import urllib.error

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import self_repair as sr


class FakeHttpError(Exception):
    """Lỗi HTTP giả để kiểm thử, không cần gọi mạng."""

    def __init__(self, status, headers=None):
        super().__init__("HTTP %d" % status)
        self.code = status
        self.headers = headers or {}


class RepairJsonTest(unittest.TestCase):
    def test_json_hop_le_khong_doi(self):
        text = '{"a": 1, "b": [true, null, "x"]}'
        value, repairs = sr.repair_json(text)
        self.assertEqual(value, {"a": 1, "b": [True, None, "x"]})
        self.assertEqual(repairs, [])

    def test_bo_bom(self):
        value, repairs = sr.repair_json('\ufeff{"a": 1}')
        self.assertEqual(value, {"a": 1})
        self.assertTrue(any("BOM" in item for item in repairs))

    def test_bo_khoi_ma_fence(self):
        text = '```json\n{"a": 1}\n```'
        value, repairs = sr.repair_json(text)
        self.assertEqual(value, {"a": 1})
        self.assertTrue(any("khối mã" in item for item in repairs))

    def test_bo_dau_phay_thua_cuoi(self):
        value, repairs = sr.repair_json('{"a": 1, "b": [1, 2,],}')
        self.assertEqual(value, {"a": 1, "b": [1, 2]})
        self.assertTrue(any("dấu phẩy thừa" in item for item in repairs))

    def test_them_dau_phay_thieu_trong_object(self):
        value, repairs = sr.repair_json('{"a": 1 "b": 2}')
        self.assertEqual(value, {"a": 1, "b": 2})
        self.assertTrue(any("dấu phẩy còn thiếu" in item for item in repairs))

    def test_them_dau_phay_thieu_trong_mang(self):
        value, repairs = sr.repair_json('[1 2 3]')
        self.assertEqual(value, [1, 2, 3])
        self.assertTrue(any("(2 chỗ)" in item for item in repairs))

    def test_them_dau_phay_thieu_giua_hai_object(self):
        value, repairs = sr.repair_json('[{"a": 1} {"b": 2}]')
        self.assertEqual(value, [{"a": 1}, {"b": 2}])
        self.assertTrue(any("dấu phẩy còn thiếu" in item for item in repairs))

    def test_doi_nhay_don_sang_nhay_kep(self):
        value, repairs = sr.repair_json("{'a': 1, 'b': 'x'}")
        self.assertEqual(value, {"a": 1, "b": "x"})
        self.assertTrue(any("nháy đơn" in item for item in repairs))

    def test_nhay_don_co_escape_va_nhay_kep_ben_trong(self):
        text = "{'note': 'it\\'s \"ok\"'}"
        value, repairs = sr.repair_json(text)
        self.assertEqual(value, {"note": 'it\'s "ok"'})
        self.assertTrue(any("nháy đơn" in item for item in repairs))

    def test_xuong_dong_that_trong_chuoi(self):
        text = '{"note": "dòng 1\ndòng 2"}'
        value, repairs = sr.repair_json(text)
        self.assertEqual(value, {"note": "dòng 1\ndòng 2"})
        self.assertTrue(any("ký tự đặc biệt" in item for item in repairs))

    def test_tab_that_trong_chuoi(self):
        value, repairs = sr.repair_json('{"note": "a\tb"}')
        self.assertEqual(value, {"note": "a\tb"})
        self.assertTrue(repairs)

    def test_nan_thanh_null(self):
        value, repairs = sr.repair_json('{"a": NaN}')
        self.assertIsNone(value["a"])
        self.assertTrue(any("NaN/Infinity" in item for item in repairs))

    def test_infinity_thanh_null(self):
        value, repairs = sr.repair_json('{"a": Infinity, "b": -Infinity}')
        self.assertIsNone(value["a"])
        self.assertIsNone(value["b"])
        self.assertTrue(any("(2 chỗ)" in item for item in repairs))

    def test_nan_trong_chuoi_khong_bi_doi(self):
        value, repairs = sr.repair_json('{"a": "NaN"}')
        self.assertEqual(value, {"a": "NaN"})
        self.assertEqual(repairs, [])

    def test_thieu_ngoac_dong_cuoi(self):
        value, repairs = sr.repair_json('{"a": [1, 2')
        self.assertEqual(value, {"a": [1, 2]})
        self.assertTrue(any("ngoặc đóng" in item for item in repairs))

    def test_chuoi_bi_cat_cuoi_duoc_dong_lai(self):
        value, repairs = sr.repair_json('{"a": "xyz')
        self.assertEqual(value, {"a": "xyz"})
        self.assertTrue(any("đóng chuỗi" in item for item in repairs))

    def test_nhieu_loi_cung_luc(self):
        text = "\ufeff```json\n{'a': 1, 'b': [1 2],}\n```"
        value, repairs = sr.repair_json(text)
        self.assertEqual(value, {"a": 1, "b": [1, 2]})
        self.assertGreaterEqual(len(repairs), 4)

    def test_khong_sua_duoc_thi_bao_loi(self):
        with self.assertRaises(sr.JsonRepairError) as caught:
            sr.repair_json("đây không phải JSON")
        self.assertIn("không sửa được JSON", str(caught.exception))

    def test_chuoi_rong_thi_bao_loi(self):
        with self.assertRaises(sr.JsonRepairError):
            sr.repair_json("")

    def test_ngoac_khong_khop_thi_bao_loi(self):
        with self.assertRaises(sr.JsonRepairError) as caught:
            sr.repair_json('{"a": [1, 2}')
        self.assertIn("ngoặc không khớp", str(caught.exception))
        self.assertIsInstance(caught.exception.repairs, list)

    def test_ngoac_dong_thua_thi_bao_loi(self):
        with self.assertRaises(sr.JsonRepairError) as caught:
            sr.repair_json('{"a": 1}}')
        self.assertIn("thừa ngoặc đóng", str(caught.exception))

    def test_khong_phai_chuoi_thi_bao_loi(self):
        with self.assertRaises(sr.JsonRepairError) as caught:
            sr.repair_json(None)
        self.assertIn("cần chuỗi JSON", str(caught.exception))

    def test_nhan_bytes_utf8(self):
        value, repairs = sr.repair_json(b'{"a": 1}')
        self.assertEqual(value, {"a": 1})
        self.assertEqual(repairs, [])


SCHEMA = {
    "type": "object",
    "properties": {
        "count": {"type": "integer", "default": 3},
        "mode": {"type": "string", "enum": ["fast", "slow"]},
        "ratio": {"type": "number"},
        "flag": {"type": "boolean"},
        "tags": {"type": "array", "items": {"type": "integer"}},
    },
    "required": ["count", "mode"],
}


class CoerceParamsTest(unittest.TestCase):
    def test_so_dang_chuoi_thanh_int(self):
        params, fixed, unfixable = sr.coerce_params(
            SCHEMA, {"count": "3", "mode": "fast"})
        self.assertEqual(params["count"], 3)
        self.assertEqual(unfixable, [])
        self.assertTrue(any("sang integer" in item for item in fixed))

    def test_float_nguyen_thanh_int(self):
        params, fixed, _ = sr.coerce_params(
            SCHEMA, {"count": 3.0, "mode": "fast"})
        self.assertEqual(params["count"], 3)
        self.assertTrue(any("sang integer" in item for item in fixed))

    def test_thieu_khoa_bat_buoc_co_default(self):
        params, fixed, unfixable = sr.coerce_params(SCHEMA, {"mode": "fast"})
        self.assertEqual(params["count"], 3)
        self.assertEqual(unfixable, [])
        self.assertTrue(any("default" in item for item in fixed))

    def test_thieu_khoa_bat_buoc_khong_default(self):
        params, _, unfixable = sr.coerce_params(SCHEMA, {"count": 1})
        self.assertNotIn("mode", params)
        self.assertEqual(len(unfixable), 1)
        self.assertIn("mode", unfixable[0])

    def test_bo_khoa_la(self):
        params, fixed, unfixable = sr.coerce_params(
            SCHEMA, {"count": 1, "mode": "fast", "extra": 9})
        self.assertNotIn("extra", params)
        self.assertEqual(unfixable, [])
        self.assertTrue(any("bỏ khoá lạ" in item for item in fixed))

    def test_enum_gan_dung(self):
        params, fixed, unfixable = sr.coerce_params(
            SCHEMA, {"count": 1, "mode": "Fast"})
        self.assertEqual(params["mode"], "fast")
        self.assertEqual(unfixable, [])
        self.assertTrue(any("enum gần đúng" in item for item in fixed))

    def test_enum_khong_khop(self):
        params, _, unfixable = sr.coerce_params(
            SCHEMA, {"count": 1, "mode": "khong-biet"})
        self.assertNotIn("mode", params)
        self.assertTrue(any("mode" in item for item in unfixable))

    def test_bool_tu_chuoi(self):
        params, _, _ = sr.coerce_params(
            SCHEMA, {"count": 1, "mode": "fast", "flag": "false"})
        self.assertIs(params["flag"], False)

    def test_string_tu_so(self):
        schema = {"type": "object", "properties": {"name": {"type": "string"}}}
        params, fixed, _ = sr.coerce_params(schema, {"name": 5})
        self.assertEqual(params["name"], "5")
        self.assertTrue(any("sang string" in item for item in fixed))

    def test_number_tu_chuoi(self):
        params, _, _ = sr.coerce_params(
            SCHEMA, {"count": 1, "mode": "fast", "ratio": "1.5"})
        self.assertEqual(params["ratio"], 1.5)

    def test_mang_tu_chuoi_json(self):
        params, fixed, unfixable = sr.coerce_params(
            SCHEMA, {"count": 1, "mode": "fast", "tags": '["1", 2]'})
        self.assertEqual(params["tags"], [1, 2])
        self.assertEqual(unfixable, [])
        self.assertTrue(any("chuỗi JSON -> list" in item for item in fixed))

    def test_object_long_nhau(self):
        schema = {
            "type": "object",
            "properties": {
                "outer": {
                    "type": "object",
                    "properties": {"count": {"type": "integer"}},
                    "required": ["count"],
                },
            },
            "required": ["outer"],
        }
        params, fixed, _ = sr.coerce_params(schema, {"outer": {"count": "2"}})
        self.assertEqual(params["outer"]["count"], 2)
        self.assertTrue(any("outer.count" in item for item in fixed))

    def test_gia_tri_khong_ep_duoc(self):
        params, _, unfixable = sr.coerce_params(
            SCHEMA, {"count": "abc", "mode": "fast"})
        self.assertNotIn("count", params)
        self.assertTrue(any("không ép được" in item for item in unfixable))

    def test_given_khong_phai_object(self):
        params, _, unfixable = sr.coerce_params(SCHEMA, ["count"])
        self.assertEqual(params, {})
        self.assertEqual(len(unfixable), 1)

    def test_du_lieu_sach_khong_doi(self):
        given = {"count": 2, "mode": "slow"}
        params, fixed, unfixable = sr.coerce_params(SCHEMA, given)
        self.assertEqual(params, given)
        self.assertEqual(fixed, [])
        self.assertEqual(unfixable, [])

    def test_khoa_khong_bat_buoc_thieu_thi_bo_qua(self):
        params, fixed, unfixable = sr.coerce_params(
            SCHEMA, {"count": 1, "mode": "fast"})
        self.assertNotIn("ratio", params)
        self.assertEqual(unfixable, [])

    def test_null_duoc_thay_bang_default(self):
        params, fixed, _ = sr.coerce_params(
            SCHEMA, {"count": None, "mode": "fast"})
        self.assertEqual(params["count"], 3)
        self.assertTrue(any("bỏ giá trị null" in item for item in fixed))

    def test_schema_sai_thi_bao_loi(self):
        schema = {"type": "object",
                  "properties": {"a": {"type": "khong-co"}}}
        with self.assertRaises(ValueError):
            sr.coerce_params(schema, {})


class RetryNetworkTest(unittest.TestCase):
    def test_thanh_cong_lan_dau(self):
        slept = []
        result, tries = sr.retry_network(
            lambda: "ok", sleep=slept.append)
        self.assertEqual((result, tries), ("ok", 1))
        self.assertEqual(slept, [])

    def test_loi_tam_thoi_roi_thanh_cong(self):
        calls = []

        def fn():
            calls.append(1)
            if len(calls) == 1:
                raise TimeoutError("hết giờ")
            return 7

        slept = []
        result, tries = sr.retry_network(fn, sleep=slept.append)
        self.assertEqual((result, tries), (7, 2))
        self.assertEqual(slept, [1.0])

    def test_backoff_tang_dan(self):
        calls = []

        def fn():
            calls.append(1)
            if len(calls) < 3:
                raise ConnectionResetError("reset")
            return "x"

        slept = []
        result, tries = sr.retry_network(fn, sleep=slept.append)
        self.assertEqual((result, tries), ("x", 3))
        self.assertEqual(slept, [1.0, 2.0])

    def test_het_luot_thi_nem_retry_exhausted(self):
        calls = []

        def fn():
            calls.append(1)
            raise FakeHttpError(503)

        slept = []
        with self.assertRaises(sr.RetryExhausted) as caught:
            sr.retry_network(fn, attempts=3, sleep=slept.append)
        self.assertEqual(caught.exception.tries, 3)
        self.assertIsInstance(caught.exception.last_error, FakeHttpError)
        self.assertEqual(len(calls), 3)
        self.assertEqual(slept, [1.0, 2.0])

    def test_401_khong_thu_lai(self):
        calls = []

        def fn():
            calls.append(1)
            raise FakeHttpError(401)

        slept = []
        with self.assertRaises(FakeHttpError):
            sr.retry_network(fn, sleep=slept.append)
        self.assertEqual(len(calls), 1)
        self.assertEqual(slept, [])

    def test_404_khong_thu_lai(self):
        calls = []

        def fn():
            calls.append(1)
            raise FakeHttpError(404)

        with self.assertRaises(FakeHttpError):
            sr.retry_network(fn, sleep=lambda delay: None)
        self.assertEqual(len(calls), 1)

    def test_loi_la_khong_thu_lai(self):
        calls = []

        def fn():
            calls.append(1)
            raise ValueError("dữ liệu hỏng")

        with self.assertRaises(ValueError):
            sr.retry_network(fn, sleep=lambda delay: None)
        self.assertEqual(len(calls), 1)

    def test_429_ton_trong_retry_after(self):
        calls = []

        def fn():
            calls.append(1)
            if len(calls) == 1:
                raise FakeHttpError(429, {"Retry-After": "7"})
            return "ok"

        slept = []
        result, tries = sr.retry_network(fn, sleep=slept.append)
        self.assertEqual((result, tries), ("ok", 2))
        self.assertEqual(slept, [7.0])

    def test_retry_after_dang_gio(self):
        calls = []
        when = email.utils.formatdate(time.time() + 20, usegmt=True)

        def fn():
            calls.append(1)
            if len(calls) == 1:
                raise FakeHttpError(429, {"Retry-After": when})
            return "ok"

        slept = []
        result, tries = sr.retry_network(fn, sleep=slept.append)
        self.assertEqual((result, tries), ("ok", 2))
        self.assertTrue(15 <= slept[0] <= 25, slept)

    def test_retry_after_khong_doc_duoc_thi_dung_backoff(self):
        calls = []

        def fn():
            calls.append(1)
            if len(calls) == 1:
                raise FakeHttpError(429, {"Retry-After": "rác"})
            return "ok"

        slept = []
        sr.retry_network(fn, base_delay=2.0, sleep=slept.append)
        self.assertEqual(slept, [2.0])

    def test_http_error_that_5xx(self):
        def fn():
            raise urllib.error.HTTPError(
                "http://127.0.0.1/x", 503, "down", {}, None)

        with self.assertRaises(sr.RetryExhausted) as caught:
            sr.retry_network(fn, attempts=2, sleep=lambda delay: None)
        self.assertEqual(caught.exception.tries, 2)

    def test_attempts_khong_hop_le(self):
        with self.assertRaises(ValueError):
            sr.retry_network(lambda: 1, attempts=0)


class ToleranceCheckTest(unittest.TestCase):
    def test_dung_muc_tieu(self):
        self.assertEqual(sr.tolerance_check(35.0, 35.0, 5.0), (True, None))

    def test_trong_dung_sai_co_canh_bao(self):
        ok, warning = sr.tolerance_check(42.3, 40.0, 5.0)
        self.assertTrue(ok)
        self.assertIsNotNone(warning)
        self.assertIn("dung sai", warning)

    def test_ngoai_dung_sai_tra_false(self):
        ok, warning = sr.tolerance_check(60.0, 40.0, 5.0)
        self.assertFalse(ok)
        self.assertIn("vượt dung sai", warning)

    def test_dung_sai_am_thi_bao_loi(self):
        with self.assertRaises(ValueError):
            sr.tolerance_check(1.0, 1.0, -1.0)

    def test_gia_tri_nan_tra_false(self):
        ok, warning = sr.tolerance_check(float("nan"), 35.0, 5.0)
        self.assertFalse(ok)
        self.assertIn("không đo được", warning)


class RepeatTrackerTest(unittest.TestCase):
    def test_hai_lan_chua_phai_doi_cach(self):
        tracker = sr.RepeatTracker()
        tracker.record("timeout")
        tracker.record("timeout")
        self.assertFalse(tracker.must_change_approach("timeout"))

    def test_lap_ba_lan_thi_doi_cach(self):
        tracker = sr.RepeatTracker()
        for _ in range(3):
            tracker.record("timeout")
        self.assertTrue(tracker.must_change_approach("timeout"))
        self.assertTrue(tracker.must_change_approach())

    def test_ma_khac_nhau_dem_rieng(self):
        tracker = sr.RepeatTracker()
        for _ in range(3):
            tracker.record("timeout")
        tracker.record("worker")
        self.assertTrue(tracker.must_change_approach("timeout"))
        self.assertFalse(tracker.must_change_approach("worker"))

    def test_phuong_an_goi_y_khac_cach_cu(self):
        tracker = sr.RepeatTracker()
        plan = tracker.suggest_alternative("timeout")
        self.assertTrue(plan)
        self.assertNotEqual(plan, sr.BASE_APPROACH)

    def test_goi_y_lien_tiep_khac_nhau(self):
        tracker = sr.RepeatTracker()
        first = tracker.suggest_alternative("timeout")
        second = tracker.suggest_alternative("timeout")
        self.assertNotEqual(first, second)

    def test_ma_la_van_co_phuong_an(self):
        tracker = sr.RepeatTracker()
        first = tracker.suggest_alternative("ma-khong-co")
        second = tracker.suggest_alternative("ma-khong-co")
        self.assertNotEqual(first, sr.BASE_APPROACH)
        self.assertNotEqual(first, second)

    def test_reset_xoa_dem(self):
        tracker = sr.RepeatTracker()
        for _ in range(3):
            tracker.record("timeout")
        tracker.reset("timeout")
        self.assertEqual(tracker.count("timeout"), 0)
        self.assertFalse(tracker.must_change_approach("timeout"))


class ShouldReplaceTaskTest(unittest.TestCase):
    def test_nhom_c_thi_thay_the(self):
        replace, reason = sr.should_replace_task("C", 0, 0)
        self.assertTrue(replace)
        self.assertIn("nhóm C", reason)

    def test_vuot_tran_lan_thu(self):
        replace, reason = sr.should_replace_task("A", 2, 0)
        self.assertTrue(replace)
        self.assertIn("đã thử", reason)

    def test_lap_ba_lan_thi_thay_the(self):
        replace, reason = sr.should_replace_task("A", 0, 3)
        self.assertTrue(replace)
        self.assertIn("lặp", reason)

    def test_nhom_a_con_thu_duoc(self):
        replace, reason = sr.should_replace_task("A", 0, 0)
        self.assertFalse(replace)
        self.assertIn("còn thử được", reason)

    def test_nhom_b_thi_cho_di_tiep(self):
        replace, reason = sr.should_replace_task("B", 9, 9)
        self.assertFalse(replace)
        self.assertIn("nhóm B", reason)

    def test_loai_la_thi_bao_loi(self):
        with self.assertRaises(ValueError):
            sr.should_replace_task("X", 0, 0)


class LoadJsonFileTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_tep_hop_le_khong_sua(self):
        path = self.dir / "job.json"
        raw = b'{"a": 1}'
        path.write_bytes(raw)
        value, repairs = sr.load_json_file(path)
        self.assertEqual(value, {"a": 1})
        self.assertEqual(repairs, [])
        self.assertEqual(path.read_bytes(), raw)
        self.assertFalse((self.dir / "job.json.bak").exists())

    def test_tep_hong_duoc_sua_va_co_bak(self):
        path = self.dir / "job.json"
        raw = b'{"a": 1,}'
        path.write_bytes(raw)
        value, repairs = sr.load_json_file(path)
        self.assertEqual(value, {"a": 1})
        self.assertTrue(repairs)
        self.assertEqual(
            (self.dir / "job.json.bak").read_bytes(), raw)
        self.assertEqual(json.loads(path.read_text()), {"a": 1})

    def test_tep_khong_sua_duoc_thi_khong_doi_tep(self):
        path = self.dir / "job.json"
        raw = b"khong phai json"
        path.write_bytes(raw)
        with self.assertRaises(sr.JsonRepairError) as caught:
            sr.load_json_file(path)
        self.assertIn("job.json", str(caught.exception))
        self.assertEqual(path.read_bytes(), raw)
        self.assertFalse((self.dir / "job.json.bak").exists())

    def test_bak_khong_bi_ghi_de(self):
        path = self.dir / "job.json"
        first = b'{"a": 1,}'
        path.write_bytes(first)
        sr.load_json_file(path)
        second = b'{"b": 2,}'
        path.write_bytes(second)
        sr.load_json_file(path)
        self.assertEqual((self.dir / "job.json.bak").read_bytes(), first)

    def test_read_json_tra_ve_gia_tri_va_goi_callback(self):
        path = self.dir / "job.json"
        path.write_bytes(b'{"a": 1,}')
        seen = []
        value = sr.read_json(
            path, on_repair=lambda p, items: seen.append((p, items)))
        self.assertEqual(value, {"a": 1})
        self.assertEqual(seen[0][0], path)
        self.assertTrue(seen[0][1])


if __name__ == "__main__":
    unittest.main()
