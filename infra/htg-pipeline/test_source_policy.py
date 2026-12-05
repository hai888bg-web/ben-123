import unittest
from source_policy import validate_sources, SourcePolicyError

def source(i, duration):
    return {"source_id": str(i), "asset_ref": "asset-"+str(i), "file_sha256": str(i)*64,
            "canonical_ref": "fixture:"+str(i), "duration_seconds": duration}

class SourcePolicyTests(unittest.TestCase):
    def test_source_counts_for_every_revision(self):
        for revision in (1,2,3):
            for count in (0,1,6):
                with self.assertRaisesRegex(SourcePolicyError,"SOURCE_COUNT_MUST_BE_2_TO_5"):
                    validate_sources([source(i,900) for i in range(count)],revision=revision)
            for count in (2,3,4,5):
                self.assertEqual(len(validate_sources([source(i,900) for i in range(count)],revision=revision)),count)
    def test_source_duration_boundaries_and_measured_duration(self):
        for revision in (2,3):
            for duration in (719.999,1500.001,6303.435):
                with self.assertRaisesRegex(SourcePolicyError,"SOURCE_MUST_BE_12_TO_25_MINUTES"):
                    validate_sources([source(1,720),source(2,duration)],revision=revision)
            rows=[source(1,720),source(2,1500)]
            validate_sources(rows,revision=revision)
            with self.assertRaisesRegex(SourcePolicyError,"SOURCE_MUST_BE_12_TO_25_MINUTES"):
                validate_sources(rows,[720,1501],revision=revision)
    def test_same_original_cannot_be_counted_twice(self):
        for field in ("source_id","asset_ref","file_sha256","canonical_ref"):
            rows=[source(1,720),source(2,1200),source(3,1500)]
            rows[2][field]=rows[0][field]
            with self.assertRaisesRegex(SourcePolicyError,"DUPLICATE_ORIGINAL_VIDEO"): validate_sources(rows)
