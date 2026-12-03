import base64
import json
import os
import pathlib
import re
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / 'data/operator/duy-youtube-publisher'))
import channel_store as registry
import publisher_bridge as bridge
import scope_registry
import sync_access
import tenant_access


class NativeScopedAccessTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        self.state = self.root / 'state'
        self.env = {'HTG_NATIVE_SCOPED_ACCESS': '1', 'HTG_BRIDGE_ROOT': str(self.root),
                    'HTG_ALLOW_LIVE_YOUTUBE_PUBLISH': '1'}
        self.now = time.time()
        self.uid = 'fixture-user'
        self.bots = {'fixture-a': 'Sỹ', 'fixture-b': 'Trang', 'fixture-c': 'Huy', 'fixture-d': 'Duy'}
        for patcher in (patch.dict(os.environ, self.env), patch.object(bridge.w, 'BRIDGE', self.root),
                        patch.object(registry, 'STATE', self.state),
                        patch.object(sync_access, '_resolve_pg_connection', return_value={'database': 'fixture', 'pg_env': {}}),
                        patch.object(sync_access, '_psql_bin', return_value='fixture-psql')):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.scope = self.register('fixture-space')

    def register(self, space, bots=None):
        scope = scope_registry.key(self.uid, space)
        registry.write(self.root / 'scopes' / (scope + '.json'), {
            'version': 1, 'userId': self.uid, 'spaceId': space, 'bots': self.bots if bots is None else bots,
        })
        return scope

    def sync_grant(self):
        def read_query(_psql, _env, _pg_env, database, sql, _timeout):
            self.assertEqual(database, 'fixture')
            self.assertIn('SET row_security = off;', sql)
            encoded = re.search(r"decode\('([A-Za-z0-9+/=]+)', 'base64'\)", sql)[1]
            entries = json.loads(base64.b64decode(encoded))
            self.assertIn({'scope': self.scope, 'space_id': 'fixture-space', 'user_id': self.uid,
                           'bots': self.bots}, entries)
            return SimpleNamespace(returncode=0, stdout=json.dumps({
                'issued_at': self.now, 'expires': {self.scope: self.now + 10},
            }))

        with patch.object(sync_access, '_run_psql', side_effect=read_query):
            self.assertEqual(sync_access._sync_native_scopes(self.env), 1)

    def test_native_scope_is_independent_of_legacy_and_cannot_leak(self):
        other = self.register('other-space')
        registry.write(self.state / 'access.json', {
            'version': 1, 'issued_at': self.now, 'users': [], 'software_users': [self.uid],
        })
        self.sync_grant()
        with patch.object(sync_access, 'parse_owners', side_effect=RuntimeError('missing')):
            self.assertTrue(bridge.valid_production_slot(self.scope, 'prep:fixture'))
            self.assertFalse(bridge.youtube_publish_enabled(self.scope))
        self.assertFalse(bridge.software_access_enabled(other))
        self.assertEqual(tenant_access.software_users(), {self.uid})
        self.assertFalse(tenant_access.authorized_users())

    def test_desktop_connection_uses_private_dynamic_native_stack(self):
        stack = self.root / 'stack'
        desktop_bridge = stack / 'data' / 'htg-bridge'
        desktop_bridge.mkdir(parents=True, mode=0o700)
        registry.write(stack / '.native-ports', {'postgres': 51234})
        private_env = stack / '.env'
        private_env.write_text('POSTGRES_PASSWORD=fixture-secret\n')
        private_env.chmod(0o600)
        with patch.dict(os.environ, {'DUY_DATABASE_URL': 'postgresql://legacy.invalid/old'}):
            with patch.object(sync_access, '_sync_native_scopes', return_value=1) as refresh:
                self.assertEqual(sync_access.sync_native_desktop(desktop_bridge), 1)
                env = refresh.call_args.args[0]
                self.assertEqual(env['DUY_PGPORT'], '51234')
                self.assertEqual(env['DUY_PGDATABASE'], 'rakazo')
                self.assertNotIn('DUY_DATABASE_URL', env)
        registry.write(self.state / 'access.json', {'version': 1, 'issued_at': self.now, 'users': [self.uid]})
        private_env.chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, '^NATIVE_DESKTOP_SYNC_FAILED$'):
            sync_access.sync_native_desktop(desktop_bridge)
        self.assertEqual(tenant_access.authorized_users(), {self.uid})
        self.assertFalse(bridge.software_access_enabled(self.scope))

    def test_bot_change_invalidates_issued_proof(self):
        self.sync_grant()
        changed = dict(self.bots)
        changed['replacement'] = changed.pop('fixture-a')
        self.register('fixture-space', bots=changed)
        self.assertFalse(bridge.software_access_enabled(self.scope))

    def test_license_expiry_caps_snapshot_ttl(self):
        self.sync_grant()
        entry, _ = tenant_access.native_scope_entry(self.root, self.scope)
        self.assertFalse(tenant_access.native_software_access(self.scope, entry, now=self.now + 10))

    def test_untrusted_snapshot_is_rejected(self):
        self.sync_grant()
        (self.state / tenant_access.NATIVE_SNAPSHOT).chmod(0o644)
        self.assertFalse(bridge.software_access_enabled(self.scope))

    def test_failed_postgres_refresh_clears_only_native_grants(self):
        self.sync_grant()
        registry.write(self.state / 'access.json', {'version': 1, 'issued_at': self.now, 'users': [self.uid]})
        with patch.object(sync_access, '_run_psql', return_value=SimpleNamespace(returncode=1, stderr='private')):
            with self.assertRaisesRegex(RuntimeError, '^NATIVE_SCOPED_SYNC_FAILED$'):
                sync_access._sync_native_scopes(self.env)
        self.assertFalse(bridge.software_access_enabled(self.scope))
        self.assertEqual(tenant_access.authorized_users(), {self.uid})


if __name__ == '__main__':
    unittest.main()
