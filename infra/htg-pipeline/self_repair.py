#!/usr/bin/env python3
"""Tự sửa lỗi ở mức dữ liệu cho pipeline HT-GROUP (LỆNH 07.1, mục 3).

Chỉ dùng thư viện chuẩn; kiểm thử chạy offline, mọi lời gọi mạng được giả
lập bằng hàm. Bảy năng lực: repair_json (a), coerce_params (b),
retry_network (c), tolerance_check (d), RepeatTracker (e),
should_replace_task (f), load_json_file/read_json (g).

Mô-đun không ghi trạng thái job vào SQLite; orchestrator.py vẫn quyết định ghi.
"""
import datetime
import difflib
import email.utils
import json
import math
import os
import pathlib
import re
import socket
import ssl
import tempfile
import time
import urllib.error

__all__ = [
    "JsonRepairError", "RetryExhausted", "RepeatTracker", "coerce_params",
    "load_json_file", "read_json", "repair_json", "retry_network",
    "should_replace_task", "tolerance_check",
]


class JsonRepairError(ValueError):
    """JSON hỏng không sửa được; ``repairs`` giữ các việc đã thử sửa."""

    def __init__(self, message, repairs=None):
        super().__init__(message)
        self.repairs = list(repairs or [])


# Ký tự điều khiển phải thoát khi nằm trong chuỗi JSON.
_CONTROL_ESCAPES = {"\n": "\\n", "\r": "\\r", "\t": "\\t",
                    "\b": "\\b", "\f": "\\f"}

_FENCE_RE = re.compile(
    r"^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$")
_NAN_RE = re.compile(r"([-+]?)\b(?:NaN|Infinity)\b")
_TRAILING_COMMA_RE = re.compile(r",(\s*)([}\]])")
_TOKEN_RE = re.compile(
    r'\s+|"(?:\\.|[^"\\])*"'
    r"|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?"
    r"|true|false|null|[{}\[\]:,]")

_VALUE_END = frozenset(("string", "number", "literal", "close"))
_VALUE_START = frozenset(("string", "number", "literal", "open"))


def _strip_fence(text):
    """Bỏ khối mã ```json ... ``` bọc ngoài. Trả (chuỗi, đã bỏ hay chưa)."""
    match = _FENCE_RE.match(text.strip())
    if match:
        return match.group(1), True
    return text, False


def _normalize_literals(text):
    """Đổi nháy đơn thành nháy kép, thoát ký tự điều khiển trong chuỗi.

    Trả (chuỗi mới, dict đếm việc đã sửa: quotes, escapes, unterminated).
    """
    out = []
    counts = {"quotes": 0, "escapes": 0, "unterminated": 0}
    index = 0
    length = len(text)
    in_string = False
    quote = ""
    while index < length:
        char = text[index]
        if not in_string:
            if char in ('"', "'"):
                in_string = True
                quote = char
                out.append('"')
                if char == "'":
                    counts["quotes"] += 1
                index += 1
                continue
            out.append(char)
            index += 1
            continue
        if char == "\\" and index + 1 < length:
            following = text[index + 1]
            if following == "'" and quote == "'":
                out.append("'")
                counts["escapes"] += 1
            else:
                out.append(char)
                out.append(following)
            index += 2
            continue
        if char == quote:
            out.append('"')
            in_string = False
            index += 1
            continue
        if char == '"' and quote == "'":
            out.append('\\"')
            counts["escapes"] += 1
            index += 1
            continue
        if char in _CONTROL_ESCAPES:
            out.append(_CONTROL_ESCAPES[char])
            counts["escapes"] += 1
            index += 1
            continue
        if char < " ":
            out.append("\\u%04x" % ord(char))
            counts["escapes"] += 1
            index += 1
            continue
        out.append(char)
        index += 1
    if in_string:
        out.append('"')
        counts["unterminated"] = 1
    return "".join(out), counts


def _outside_spans(text):
    """Trả các khoảng (bắt đầu, kết thúc) là chuỗi đã đóng trong ``text``."""
    spans = []
    index = 0
    length = len(text)
    while index < length:
        if text[index] != '"':
            index += 1
            continue
        start = index
        index += 1
        while index < length:
            if text[index] == "\\":
                index += 2
                continue
            if text[index] == '"':
                index += 1
                break
            index += 1
        spans.append((start, index))
    return spans


def _map_outside_strings(text, transformer):
    """Áp ``transformer`` lên phần nằm ngoài chuỗi. Trả (chuỗi, tổng đếm)."""
    parts = []
    last = 0
    total = 0
    for start, end in _outside_spans(text):
        chunk, count = transformer(text[last:start])
        parts.append(chunk)
        parts.append(text[start:end])
        total += count
        last = end
    chunk, count = transformer(text[last:])
    parts.append(chunk)
    total += count
    return "".join(parts), total


def _nan_to_null(chunk):
    """Thay NaN/Infinity/-Infinity bằng null ngoài chuỗi."""
    return _NAN_RE.subn("null", chunk)


def _drop_trailing_commas(chunk):
    """Bỏ dấu phẩy thừa ngay trước ngoặc đóng."""
    return _TRAILING_COMMA_RE.subn(r"\1\2", chunk)


def _token_kind(token):
    """Phân loại một token để biết có cần thêm dấu phẩy hay không."""
    if token.startswith('"'):
        return "string"
    if token in ("{", "["):
        return "open"
    if token in ("}", "]"):
        return "close"
    if token in (":", ","):
        return "punct"
    if token in ("true", "false", "null"):
        return "literal"
    if token and (token[0].isdigit() or token[0] in "-+."):
        return "number"
    return "unknown"


def _insert_missing_commas(text):
    """Thêm dấu phẩy giữa hai giá trị đứng cạnh nhau. Trả (chuỗi, số chỗ)."""
    inserts = []
    matched_end = 0
    previous_kind = None
    previous_end = 0
    for match in _TOKEN_RE.finditer(text):
        if match.start() != matched_end:
            previous_kind = None
        token = match.group(0)
        matched_end = match.end()
        if token.isspace():
            continue
        kind = _token_kind(token)
        if previous_kind in _VALUE_END and kind in _VALUE_START:
            inserts.append(previous_end)
        previous_kind = kind
        previous_end = match.end()
    if not inserts:
        return text, 0
    parts = []
    last = 0
    for position in inserts:
        parts.append(text[last:position])
        parts.append(", ")
        last = position
    parts.append(text[last:])
    return "".join(parts), len(inserts)


def _balance_brackets(text):
    """Đóng các ngoặc bị thiếu ở cuối. Trả (chuỗi, phần ngoặc đã thêm)."""
    stack = []
    index = 0
    length = len(text)
    in_string = False
    while index < length:
        char = text[index]
        if in_string:
            if char == "\\":
                index += 2
                continue
            if char == '"':
                in_string = False
            index += 1
            continue
        if char == '"':
            in_string = True
        elif char == "{":
            stack.append("}")
        elif char == "[":
            stack.append("]")
        elif char in "}]":
            if not stack:
                raise JsonRepairError("thừa ngoặc đóng %r ở vị trí %d"
                                      % (char, index))
            if stack[-1] != char:
                raise JsonRepairError(
                    "ngoặc không khớp: cần %r nhưng gặp %r ở vị trí %d"
                    % (stack[-1], char, index))
            stack.pop()
        index += 1
    if in_string:
        text += '"'
    added = "".join(reversed(stack))
    return text + added, added


def repair_json(text):
    """Sửa JSON hỏng. Trả (giá trị Python, danh sách việc đã sửa).

    Sửa được: thiếu dấu phẩy, phẩy thừa cuối, ngoặc đóng thiếu, nháy đơn, BOM,
    khối ```json```, xuống dòng thật trong chuỗi, NaN/Infinity (thành null).
    Không sửa được thì ném ``JsonRepairError``, không bao giờ trả giá trị đoán.
    """
    if isinstance(text, (bytes, bytearray)):
        try:
            text = bytes(text).decode("utf-8")
        except UnicodeDecodeError as error:
            raise JsonRepairError(
                "không giải mã được UTF-8: %s" % error) from None
    if not isinstance(text, str):
        raise JsonRepairError(
            "cần chuỗi JSON, nhận %s" % type(text).__name__)
    repairs = []
    if text.startswith("\ufeff"):
        text = text[1:]
        repairs.append("bỏ BOM ở đầu chuỗi")
    text, had_fence = _strip_fence(text)
    if had_fence:
        repairs.append("bỏ khối mã ```...``` bọc ngoài")
    try:
        text, counts = _normalize_literals(text)
        if counts["quotes"]:
            repairs.append(
                "đổi nháy đơn thành nháy kép (%d chỗ)" % counts["quotes"])
        if counts["escapes"]:
            repairs.append(
                "thoát ký tự đặc biệt trong chuỗi (%d chỗ)"
                % counts["escapes"])
        if counts["unterminated"]:
            repairs.append("đóng chuỗi bị thiếu ở cuối")
        text, nan_count = _map_outside_strings(text, _nan_to_null)
        if nan_count:
            repairs.append(
                "thay NaN/Infinity bằng null (%d chỗ)" % nan_count)
        text, comma_count = _map_outside_strings(
            text, _drop_trailing_commas)
        if comma_count:
            repairs.append(
                "bỏ dấu phẩy thừa trước ngoặc đóng (%d chỗ)"
                % comma_count)
        text, added_count = _insert_missing_commas(text)
        if added_count:
            repairs.append(
                "thêm dấu phẩy còn thiếu (%d chỗ)" % added_count)
        text, added_closers = _balance_brackets(text)
        if added_closers:
            repairs.append(
                "thêm ngoặc đóng bị thiếu: %s" % added_closers)
    except JsonRepairError as error:
        error.repairs = repairs + error.repairs
        raise
    try:
        value = json.loads(text)
    except ValueError as error:
        raise JsonRepairError(
            "không sửa được JSON: %s (đã thử: %s)"
            % (error, "; ".join(repairs) or "không có việc nào sửa được")) \
            from None
    return value, repairs


_JSON_TYPES = (
    "object", "array", "string", "integer", "number", "boolean")
_BOOL_TEXT = {
    "true": True, "false": False,
    "1": True, "0": False,
    "yes": True, "no": False,
    "on": True, "off": False,
}


def _validate_schema(spec, path="schema"):
    """Kiểm cấu trúc schema trước khi dùng. Sai cấu trúc thì ném ValueError."""
    if not isinstance(spec, dict):
        raise ValueError("%s: phải là dict, nhận %s"
                         % (path, type(spec).__name__))
    kind = spec.get("type")
    if kind is not None and kind not in _JSON_TYPES:
        raise ValueError("%s: type không hỗ trợ: %r" % (path, kind))
    enum = spec.get("enum")
    if enum is not None and not isinstance(enum, (list, tuple)):
        raise ValueError("%s: enum phải là list" % path)
    properties = spec.get("properties")
    if properties is not None:
        if not isinstance(properties, dict):
            raise ValueError("%s: properties phải là dict" % path)
        for name, child in properties.items():
            if not isinstance(name, str) or not name:
                raise ValueError("%s: tên thuộc tính phải là chuỗi khác rỗng"
                                 % path)
            _validate_schema(child, "%s.%s" % (path, name))
    required = spec.get("required")
    if required is not None:
        if not isinstance(required, (list, tuple)):
            raise ValueError("%s: required phải là list" % path)
        for name in required:
            if not isinstance(name, str):
                raise ValueError("%s: required phải là list chuỗi" % path)
            if properties is None or name not in properties:
                raise ValueError(
                    "%s: required %r không có trong properties"
                    % (path, name))
    items = spec.get("items")
    if items is not None:
        _validate_schema(items, path + "[]")


def _coerce_fail(path, value, kind, unfixable):
    """Ghi lý do không ép được rồi trả (None, False)."""
    unfixable.append(
        "%s: không ép được %r (%s) sang %s"
        % (path, value, type(value).__name__, kind))
    return None, False


def _coerce_string(value, path, fixed, unfixable):
    """Ép giá trị sang string khi có thể."""
    if isinstance(value, str):
        return value, True
    if isinstance(value, bool):
        converted = "true" if value else "false"
    elif isinstance(value, (int, float)):
        converted = str(value)
    else:
        return _coerce_fail(path, value, "string", unfixable)
    fixed.append("%s: %r -> %r (sang string)" % (path, value, converted))
    return converted, True


def _coerce_boolean(value, path, fixed, unfixable):
    """Ép giá trị sang boolean khi có thể."""
    if isinstance(value, bool):
        return value, True
    converted = None
    if isinstance(value, (int, float)) and value in (0, 1):
        converted = bool(value)
    elif isinstance(value, str):
        converted = _BOOL_TEXT.get(value.strip().lower())
    if converted is None:
        return _coerce_fail(path, value, "boolean", unfixable)
    fixed.append("%s: %r -> %r (sang boolean)" % (path, value, converted))
    return converted, True


def _coerce_integer(value, path, fixed, unfixable):
    """Ép giá trị sang số nguyên khi có thể."""
    if isinstance(value, bool):
        return _coerce_fail(path, value, "integer", unfixable)
    converted = None
    if isinstance(value, int):
        return value, True
    if isinstance(value, float):
        if math.isfinite(value) and value.is_integer():
            converted = int(value)
    elif isinstance(value, str):
        text = value.strip()
        try:
            converted = int(text)
        except ValueError:
            try:
                number = float(text)
            except ValueError:
                number = None
            if number is not None and math.isfinite(number) \
                    and number.is_integer():
                converted = int(number)
    if converted is None:
        return _coerce_fail(path, value, "integer", unfixable)
    fixed.append("%s: %r -> %r (sang integer)" % (path, value, converted))
    return converted, True


def _coerce_number(value, path, fixed, unfixable):
    """Ép giá trị sang số thực hữu hạn khi có thể."""
    if isinstance(value, bool):
        return _coerce_fail(path, value, "number", unfixable)
    if isinstance(value, int):
        return value, True
    if isinstance(value, float):
        if math.isfinite(value):
            return value, True
        return _coerce_fail(path, value, "number", unfixable)
    if isinstance(value, str):
        try:
            number = float(value.strip())
        except ValueError:
            number = None
        if number is not None and math.isfinite(number):
            fixed.append(
                "%s: %r -> %r (sang number)" % (path, value, number))
            return number, True
    return _coerce_fail(path, value, "number", unfixable)


def _near_enum(value, enum):
    """Tìm giá trị enum gần đúng (khác hoa thường, thừa khoảng trắng)."""
    lookup = {}
    for item in enum:
        lookup.setdefault(str(item).strip().lower(), item)
    text = str(value).strip().lower()
    if text in lookup:
        return lookup[text]
    close = difflib.get_close_matches(text, list(lookup), n=1, cutoff=0.6)
    if close:
        return lookup[close[0]]
    return None


def _apply_enum(spec, value, path, fixed, unfixable):
    """Đưa giá trị về enum nếu gần đúng; ngoài miền thì ghi không sửa được."""
    enum = spec.get("enum")
    if enum is None:
        return value, True
    if any(value == item for item in enum):
        return value, True
    alternative = _near_enum(value, enum)
    if alternative is not None:
        fixed.append("%s: %r -> %r (enum gần đúng)"
                     % (path, value, alternative))
        return alternative, True
    unfixable.append("%s: %r nằm ngoài enum %r"
                     % (path, value, list(enum)))
    return value, False


def _coerce_object(spec, given, prefix, fixed, unfixable):
    """Ép object theo properties/required/default. Trả dict đã dùng được."""
    properties = spec.get("properties") or {}
    required = set(spec.get("required") or ())
    result = {}
    for key in given:
        if key not in properties:
            fixed.append("%s%s: bỏ khoá lạ (schema không khai báo)"
                         % (prefix, key))
    for key, child in properties.items():
        path = "%s%s" % (prefix, key)
        present = key in given and given[key] is not None
        if present:
            value, ok = _coerce_value(child, given[key], path, fixed,
                                      unfixable)
            if ok:
                result[key] = value
            continue
        if key in given:
            fixed.append("%s: bỏ giá trị null" % path)
        if "default" in child:
            default, ok = _coerce_value(
                child, child["default"], path + ".default", [], [])
            if not ok:
                raise ValueError(
                    "%s: default %r không hợp lệ với schema"
                    % (path, child["default"]))
            result[key] = default
            fixed.append("%s: thiếu, dùng default %r" % (path, default))
            continue
        if key in required:
            state = "đang null" if key in given else "bị thiếu"
            unfixable.append(
                "%s: khoá bắt buộc %s và không có default" % (path, state))
    return result


def _coerce_value(spec, value, path, fixed, unfixable):
    """Ép giá trị theo một mục schema. Trả (giá trị, có dùng được không)."""
    kind = spec.get("type")
    if kind is None:
        if "properties" in spec:
            kind = "object"
        elif "items" in spec:
            kind = "array"
        else:
            return value, True
    if kind == "object":
        if not isinstance(value, dict):
            return _coerce_fail(path, value, kind, unfixable)
        converted = _coerce_object(
            spec, value, path + ".", fixed, unfixable)
    elif kind == "array":
        converted, ok = _coerce_array(spec, value, path, fixed, unfixable)
        if not ok:
            return None, False
    else:
        coercer = {
            "string": _coerce_string,
            "boolean": _coerce_boolean,
            "integer": _coerce_integer,
            "number": _coerce_number,
        }.get(kind)
        if coercer is None:
            return value, True
        converted, ok = coercer(value, path, fixed, unfixable)
        if not ok:
            return None, False
    return _apply_enum(spec, converted, path, fixed, unfixable)


def _coerce_array(spec, value, path, fixed, unfixable):
    """Ép một mảng và từng phần tử theo ``items``."""
    if isinstance(value, tuple):
        value = list(value)
        fixed.append("%s: tuple -> list" % path)
    elif isinstance(value, str):
        try:
            parsed = json.loads(value)
        except ValueError:
            parsed = None
        if not isinstance(parsed, list):
            return _coerce_fail(path, value, "array", unfixable)
        fixed.append("%s: chuỗi JSON -> list" % path)
        value = parsed
    elif not isinstance(value, list):
        return _coerce_fail(path, value, "array", unfixable)
    items_spec = spec.get("items")
    result = []
    for index, item in enumerate(value):
        if items_spec is None:
            result.append(item)
            continue
        item_path = "%s[%d]" % (path, index)
        coerced, ok = _coerce_value(
            items_spec, item, item_path, fixed, unfixable)
        if ok:
            result.append(coerced)
        else:
            unfixable.append(
                "%s: bỏ phần tử %d vì không ép được" % (path, index))
    return result, True


def coerce_params(schema, given):
    """Ép tham số theo schema. Trả (params, fixed, unfixable).

    ``params`` là giá trị dùng được; ``fixed`` là việc đã sửa; ``unfixable``
    là việc không sửa được kèm lý do (khoá đó bị bỏ khỏi params). Sửa được:
    kiểu sai ("3" -> 3), thiếu khoá bắt buộc có default, khoá lạ, enum gần
    đúng, chuỗi JSON thành mảng, object lồng nhau. Schema sai cấu trúc thì
    ném ``ValueError`` vì đó là lỗi lập trình, không phải dữ liệu.
    """
    _validate_schema(schema)
    if schema.get("type") not in (None, "object"):
        raise ValueError("schema gốc phải là type object, nhận %r"
                         % schema.get("type"))
    fixed = []
    unfixable = []
    if not isinstance(given, dict):
        unfixable.append(
            "given: phải là object, nhận %s" % type(given).__name__)
        return {}, fixed, unfixable
    params = _coerce_object(schema, given, "", fixed, unfixable)
    return params, fixed, unfixable


_TRANSIENT_HTTP = frozenset([408, 425, 429] + list(range(500, 600)))
_PERMANENT_HTTP = frozenset(
    [400, 401, 403, 404, 405, 409, 410, 412, 413, 414, 415, 422])


class RetryExhausted(RuntimeError):
    """Đã thử hết số lần cho phép mà vẫn lỗi tạm thời."""

    def __init__(self, tries, last_error):
        super().__init__(
            "đã thử %d lần vẫn lỗi: %s: %s"
            % (tries, type(last_error).__name__, last_error))
        self.tries = tries
        self.last_error = last_error


def _http_status(error):
    """Đọc mã HTTP từ exception nếu có."""
    for attribute in ("code", "status", "status_code"):
        value = getattr(error, attribute, None)
        if isinstance(value, int) and not isinstance(value, bool) \
                and 100 <= value <= 599:
            return value
    return None


def _retry_after_seconds(error):
    """Đọc Retry-After (giây hoặc giờ HTTP) từ exception. Không có thì None."""
    raw = None
    headers = getattr(error, "headers", None)
    if headers is not None:
        try:
            raw = headers.get("Retry-After")
            if raw is None:
                raw = headers.get("retry-after")
        except (AttributeError, TypeError):
            raw = None
    if raw is None:
        try:
            raw = getattr(error, "retry_after", None)
        except (AttributeError, KeyError):
            raw = None
    if raw is None:
        return None
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return max(0.0, float(raw))
    text = str(raw).strip()
    try:
        return max(0.0, float(text))
    except ValueError:
        pass
    try:
        when = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError):
        return None
    if when is None:
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=datetime.timezone.utc)
    seconds = (when - datetime.datetime.now(datetime.timezone.utc))
    return max(0.0, seconds.total_seconds())


def _is_transient(error):
    """True nếu lỗi có thể tự hết (timeout, reset, 5xx, 429).

    Lỗi không rõ nguyên nhân bị coi là vĩnh viễn: không thử lại mù.
    """
    status = _http_status(error)
    if status is not None:
        if status in _TRANSIENT_HTTP:
            return True
        if status in _PERMANENT_HTTP:
            return False
        return False
    if isinstance(error, (TimeoutError, socket.timeout)):
        return True
    if isinstance(error, ConnectionError):
        return True
    if isinstance(error, socket.gaierror):
        return True
    if isinstance(error, ssl.SSLError):
        return False
    if isinstance(error, urllib.error.URLError):
        reason = error.reason
        if isinstance(reason, BaseException):
            return _is_transient(reason)
        return True
    return False


def retry_network(fn, attempts=3, base_delay=1.0, sleep=time.sleep):
    """Gọi ``fn`` và thử lại khi lỗi tạm thời. Trả (kết quả, số lần đã thử).

    Tạm thời: timeout, connection reset/refused, HTTP 5xx, 408, 429; giãn cách
    ``base_delay * 2 ** (lần - 1)``, có Retry-After thì dùng đúng giá trị đó.
    Vĩnh viễn (400/401/403/404/... và lỗi lạ) thì ném lại exception gốc, không
    thử lại. Hết lượt vẫn lỗi tạm thời thì ném ``RetryExhausted``.
    ``sleep`` cho phép kiểm thử không phải ngủ thật.
    """
    if not isinstance(attempts, int) or isinstance(attempts, bool) \
            or attempts < 1:
        raise ValueError("attempts phải là số nguyên >= 1")
    base_delay = float(base_delay)
    if not math.isfinite(base_delay) or base_delay < 0:
        raise ValueError("base_delay phải là số hữu hạn không âm")
    tries = 0
    while tries < attempts:
        tries += 1
        try:
            return fn(), tries
        except Exception as error:
            if not _is_transient(error):
                raise
            if tries >= attempts:
                raise RetryExhausted(tries, error) from error
            delay = _retry_after_seconds(error)
            if delay is None:
                delay = base_delay * (2 ** (tries - 1))
            sleep(delay)
    raise RetryExhausted(tries, RuntimeError("không có lần thử nào"))


def tolerance_check(measured, target, tol):
    """So ``measured`` với ``target`` trong dung sai tuyệt đối ``tol``.

    Trả (ok, warning): đúng mục tiêu là (True, None); lệch trong dung sai là
    (True, cảnh báo) để ghi log rồi đi tiếp; ngoài dung sai là (False, lý do).
    Không đo được (NaN/inf) thì coi như ngoài dung sai, không ném lỗi.
    """
    try:
        measured = float(measured)
        target = float(target)
        tol = float(tol)
    except (TypeError, ValueError):
        raise ValueError(
            "measured, target và tol phải là số") from None
    if not math.isfinite(tol) or tol < 0:
        raise ValueError("tol phải là số hữu hạn không âm")
    if not (math.isfinite(measured) and math.isfinite(target)):
        return False, "không đo được: giá trị không hữu hạn"
    deviation = abs(measured - target)
    if deviation == 0.0:
        return True, None
    if deviation <= tol:
        return True, (
            "lệch %.6g so với mục tiêu %.6g, vẫn trong dung sai ±%.6g: "
            "ghi cảnh báo và cho đi tiếp" % (deviation, target, tol))
    return False, (
        "lệch %.6g so với mục tiêu %.6g, vượt dung sai ±%.6g"
        % (deviation, target, tol))


BASE_APPROACH = "thử lại y nguyên tham số cũ"

_PLANS = {
    "timeout": (
        "tăng thời gian chờ cho bước hỏng rồi chạy lại đúng bước đó",
        "hạ tải bước nặng: giảm độ phân giải hoặc tắt bước phụ rồi chạy lại",
        "tách việc thành hai phần nhỏ hơn và chạy lại từ checkpoint gần nhất",
    ),
    "worker": (
        "chạy lại kèm log chi tiết để lấy mã lỗi thật thay vì thử lại mù",
        "dựng lại môi trường runtime sạch rồi chạy lại bước hỏng",
        "tạo nhiệm vụ thay thế với nguồn đã qua kiểm",
    ),
    "runtime": (
        "cài hoặc bật đúng thành phần thiếu rồi chạy lại bước hỏng",
        "dựng lại môi trường sạch từ requirements.lock rồi chạy lại",
        "tạo nhiệm vụ thay thế trên máy đã đủ thành phần",
    ),
    "admission": (
        "xin lại quyền hoặc hash đúng cho nguồn rồi nộp lại",
        "bỏ nguồn gây lỗi và chọn nguồn khác đã qua kiểm",
        "tạo nhiệm vụ thay thế cho chỗ đang trống",
    ),
    "source_unsafe": (
        "bỏ nguồn không cắt an toàn được và chọn nguồn khác",
        "đổi cách dựng cảnh cho nguồn này rồi kiểm lại khả năng cắt",
        "tạo nhiệm vụ thay thế cho chỗ đang trống",
    ),
    "rights": (
        "xin lại bằng chứng quyền sử dụng rồi mới chạy lại",
        "thay bằng nguồn khác đã có bằng chứng quyền",
        "báo người vận hành quyết định, không tự bỏ qua",
    ),
    "network": (
        "thử lại sau khi chờ lâu hơn và kiểm kết nối tới dịch vụ",
        "chuyển sang endpoint dự phòng đã cấu hình rồi thử lại",
        "tạm hoãn việc này và chuyển sang nhiệm vụ khác",
    ),
    "retention_minor": (
        "kiểm lại phép đo tỷ lệ giữ nguồn bằng ffprobe trước khi kết luận",
        "ghi cảnh báo và cho đi tiếp theo đúng biên đã được duyệt",
        "báo người vận hành nếu cùng mã này còn lặp",
    ),
    "retention_hard": (
        "chọn nguồn khác có tỷ lệ giữ nguồn nằm trong biên",
        "cắt lại cảnh bằng tay rồi đo lại tỷ lệ",
        "tạo nhiệm vụ thay thế cho chỗ đang trống",
    ),
    "unknown": (
        "ghi log chi tiết hơn để biết chắc nguyên nhân trước khi làm lại",
        "chạy lại từ checkpoint gần nhất với tham số an toàn hơn",
        "tạo nhiệm vụ thay thế thay vì thử lại mù",
    ),
}

_GENERIC_PLANS = (
    "đổi tham số đầu vào (thời gian chờ, kích thước, nguồn) rồi chạy lại",
    "chạy lại từ checkpoint gần nhất thay vì chạy lại từ đầu",
    "tạo nhiệm vụ thay thế cho chỗ đang trống",
)


class RepeatTracker:
    """Đếm lỗi theo mã; lặp đủ ``limit`` lần (mặc định 3) thì buộc đổi cách.

    ``must_change_approach`` trả True; ``suggest_alternative`` trả phương án
    khác cách cũ và không lặp lại phương án vừa đưa.
    """

    def __init__(self, limit=3):
        if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
            raise ValueError("limit phải là số nguyên >= 1")
        self.limit = limit
        self._counts = {}
        self._suggestions = {}
    def record(self, code):
        """Ghi thêm một lần gặp mã lỗi. Trả số lần đã gặp."""
        key = str(code or "").strip()
        if not key:
            raise ValueError("mã lỗi phải là chuỗi khác rỗng")
        self._counts[key] = self._counts.get(key, 0) + 1
        return self._counts[key]

    def count(self, code):
        """Số lần đã gặp một mã lỗi."""
        return self._counts.get(str(code or "").strip(), 0)

    def must_change_approach(self, code=None):
        """True nếu mã (hoặc mọi mã khi ``code`` là None) đã chạm trần."""
        if code is None:
            return any(count >= self.limit for count in self._counts.values())
        return self.count(code) >= self.limit

    def suggest_alternative(self, code):
        """Trả phương án khác cách cũ; gọi liên tiếp ra phương án khác nhau."""
        key = str(code or "").strip()
        if not key:
            raise ValueError("mã lỗi phải là chuỗi khác rỗng")
        plans = _PLANS.get(key, _GENERIC_PLANS)
        index = self._suggestions.get(key, 0)
        self._suggestions[key] = index + 1
        return plans[index % len(plans)]

    def reset(self, code=None):
        """Xoá bộ đếm (và phương án đã đưa) của một mã, hoặc của tất cả."""
        if code is None:
            self._counts.clear()
            self._suggestions.clear()
            return
        key = str(code).strip()
        self._counts.pop(key, None)
        self._suggestions.pop(key, None)


REPLACE_MAX_ATTEMPTS, REPLACE_REPEAT_LIMIT = 2, 3


def should_replace_task(failure_class, attempts, repeats,
                        max_attempts=REPLACE_MAX_ATTEMPTS,
                        repeat_limit=REPLACE_REPEAT_LIMIT):
    """Trả (có nên tạo nhiệm vụ thay thế, lý do).

    Thay thế khi loại C, lặp tới trần hoặc thử quá trần; loại B cho đi tiếp;
    loại A còn lượt thì thử lại. Tham số sai kiểu thì ném ``ValueError``.
    """
    kind = str(failure_class or "").strip().upper()
    if kind not in ("A", "B", "C", "NONE"):
        raise ValueError(
            "failure_class phải là A, B, C hoặc none, nhận %r"
            % failure_class)
    for name, value in (("attempts", attempts), ("repeats", repeats)):
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise ValueError("%s phải là số nguyên >= 0" % name)
    if not isinstance(max_attempts, int) or max_attempts < 1:
        raise ValueError("max_attempts phải là số nguyên >= 1")
    if not isinstance(repeat_limit, int) or repeat_limit < 1:
        raise ValueError("repeat_limit phải là số nguyên >= 1")
    if kind == "B":
        return False, (
            "nhóm B: lệch trong dung sai, ghi cảnh báo và cho đi tiếp")
    if kind == "NONE":
        return False, "không phải lỗi, không cần nhiệm vụ thay thế"
    if kind == "C":
        return True, "nhóm C: nhiệm vụ hiện tại không cứu được"
    if repeats >= repeat_limit:
        return True, (
            "cùng mã lỗi lặp %d lần (trần %d): đổi cách, không thử lại"
            % (repeats, repeat_limit))
    if attempts >= max_attempts:
        return True, (
            "đã thử %d lần (trần %d)"
            % (attempts, max_attempts))
    return False, (
        "còn thử được: %d/%d lần, lặp %d/%d lần"
        % (attempts, max_attempts, repeats, repeat_limit))


def _write_json_atomic(path, value):
    """Ghi JSON an toàn: tệp tạm cùng thư mục, fsync, đổi tên, quyền 0600."""
    directory = path.parent if str(path.parent) else pathlib.Path(".")
    handle, temp_name = tempfile.mkstemp(
        prefix=path.name + ".", suffix=".tmp", dir=str(directory))
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temp_name, 0o600)
        os.replace(temp_name, str(path))
    except BaseException:
        try:
            os.unlink(temp_name)
        except OSError:
            pass
        raise


def _write_backup(path, raw):
    """Ghi bản gốc thành ``.bak`` nếu chưa có. Không ghi đè bản cũ."""
    backup = path.with_name(path.name + ".bak")
    if backup.exists():
        return backup
    backup.write_bytes(raw)
    try:
        os.chmod(str(backup), 0o600)
    except OSError:
        pass
    return backup


def load_json_file(path):
    """Đọc tệp JSON, tự sửa nếu hỏng. Trả (giá trị, danh sách việc đã sửa).

    Tệp hợp lệ: trả nguyên giá trị. Tệp hỏng sửa được: sao lưu bản gốc thành
    .bak rồi ghi bản đã sửa. Tệp không sửa được: ném lỗi, không đụng vào tệp.
    """
    path = pathlib.Path(path)
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        raise JsonRepairError(
            "%s: không giải mã được UTF-8: %s" % (path, error)) from None
    try:
        value, repairs = repair_json(text)
    except JsonRepairError as error:
        raise JsonRepairError(
            "%s: %s" % (path, error), repairs=error.repairs) from None
    if repairs:
        _write_backup(path, raw)
        _write_json_atomic(path, value)
    return value, repairs


def read_json(path, on_repair=None):
    """Như ``load_json_file`` nhưng chỉ trả giá trị, dùng thay ``read()``.

    ``on_repair(path, repairs)`` được gọi khi tệp phải sửa để ghi log.
    """
    value, repairs = load_json_file(path)
    if repairs and on_repair is not None:
        on_repair(path, repairs)
    return value
