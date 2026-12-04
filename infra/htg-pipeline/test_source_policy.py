import unittest
from source_policy import validate_sources, SourcePolicyError

def source(i, duration):
    return {"source_id": str(i), "asset_ref": "asset-"+str(i), "file_sha256": str(i)*64,
            "canonical_ref": "fixture:"+str(i), "duration_seconds": duration}

class SourcePolicyTests(unittest.TestCase):
    def test_requires_three_or_four_distinct_originals(self):
        for count in (0,1,2,5):
            with self.assertRaisesRegex(SourcePolicyError,"SOURCE_COUNT_MUST_BE_3_OR_4"):
                validate_sources([source(i,600) for i in range(count)])
        for count in (3,4):
            self.assertEqual(len(validate_sources([source(i,900) for i in range(count)])),count)
    def test_strict_source_duration_and_measured_duration(self):
        for duration in (1200,1200.001,6303.435):
            rows=[source(1,600),source(2,700),source(3,duration)]
            with self.assertRaisesRegex(SourcePolicyError,"SOURCE_MUST_BE_UNDER_20_MINUTES"): validate_sources(rows)
        rows=[source(1,600),source(2,700),source(3,1199.999)]
        validate_sources(rows)
        with self.assertRaisesRegex(SourcePolicyError,"SOURCE_MUST_BE_UNDER_20_MINUTES"):
            validate_sources(rows,[600,700,1200])
    def test_same_original_cannot_be_counted_twice(self):
        for field in ("source_id","asset_ref","file_sha256","canonical_ref"):
            rows=[source(1,600),source(2,700),source(3,800)]
            rows[2][field]=rows[0][field]
            with self.assertRaisesRegex(SourcePolicyError,"DUPLICATE_ORIGINAL_VIDEO"): validate_sources(rows)
