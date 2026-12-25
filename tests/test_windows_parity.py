"""Synthetic Windows parity tests; no live music, Google account, or network access."""
import io,json,socket,tempfile,unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request,build_opener,ProxyHandler
from desktop_layout import calculate_layout
from desktop_stream import BlockCache, parse_range
import desktop_setup,cloud_backend,desktop_auth,player

class LayoutTests(unittest.TestCase):
    def test_work_area_and_monitor_positions(self):
        for work,dpi in [((0,0,2560,1040),96),((0,0,1280,680),96),((-1920,40,0,1080),96),((0,0,3840,2100),192),((0,0,1440,2560),144)]:
            for scale in (.8,1,1.25):
                layout=calculate_layout(work,dpi,scale)
                self.assertEqual((layout.x,layout.y),work[:2])
                self.assertEqual(layout.height,work[3]-work[1])
                self.assertEqual(layout.width,layout.column)
                self.assertLessEqual(layout.width,work[2]-work[0])
                self.assertAlmostEqual(layout.css_column,layout.width*96/dpi)
    def test_original_proportion(self):
        self.assertEqual(calculate_layout((0,0,2560,1080)).width,400)
        self.assertEqual(calculate_layout((0,0,3840,2160),192,1).css_column,400)

    def test_small_work_area_uses_available_width(self):
        self.assertEqual(calculate_layout((0,0,300,650)).width,300)

class SetupTests(unittest.TestCase):
    def test_fresh_and_migrate_and_persist(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)
            with patch.object(desktop_setup,'CONFIG_DIR',path),patch.object(desktop_setup,'PATH',path/'desktop_setup.json'):
                self.assertEqual(desktop_setup.get_setup(),{'complete':False,'localEnabled':False,'scale':1})
                desktop_setup.change_setup(complete=True,localEnabled=False)
                self.assertTrue(desktop_setup.get_setup()['complete'])
                self.assertFalse(desktop_setup.get_setup()['localEnabled'])
                (path/'desktop_setup.json').unlink()
                (path/'collections.json').write_text('{}')
                self.assertTrue(desktop_setup.get_setup()['localEnabled'])
                self.assertEqual((path/'collections.json').read_text(),'{}')
    def test_native_source_gate(self):
        handler=SimpleNamespace(server=SimpleNamespace(wrld_native=True))
        with patch.object(desktop_setup,'get_setup',return_value={'complete':False,'localEnabled':False}):
            self.assertFalse(player.Handler.source_allowed(handler,'/api/tracks'))
            self.assertFalse(player.Handler.source_allowed(handler,'/api/cloud/tracks'))
        with patch.object(desktop_setup,'get_setup',return_value={'complete':True,'localEnabled':False}),patch.object(cloud_backend,'cloud_status',return_value={'configured':True}):
            self.assertFalse(player.Handler.source_allowed(handler,'/media/song'))
            self.assertTrue(player.Handler.source_allowed(handler,'/cloud/media/song'))

class AuthTests(unittest.TestCase):
    def test_dpapi_record_migration_and_logout(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)
            with patch.object(cloud_backend,'CONFIG_DIR',path),patch.object(cloud_backend,'SECRET_PATH',path/'cloud_token.bin'),patch.object(cloud_backend,'_crypt',side_effect=lambda data,decrypt:data),patch.object(cloud_backend,'_auth_json') as request:
                cloud_backend.set_token('a'*64)
                self.assertTrue(cloud_backend.cloud_status()['legacy'])
                request.return_value={'token':'gacct_'+'b'*64,'email':'sample@example.test','name':'Test Listener','role':'guest'}
                cloud_backend.google_signin('synthetic','c'*64)
                self.assertEqual(cloud_backend.cloud_status()['profile']['name'],'Test Listener')
                self.assertNotIn('gacct_',str(cloud_backend.cloud_status()))
                self.assertEqual(cloud_backend._read_token(),'gacct_'+'b'*64)
                cloud_backend.sign_out()
                self.assertFalse(cloud_backend.cloud_status()['configured'])
                self.assertFalse((path/'cloud_token.bin').exists())
    def test_browser_page_contains_nonce_and_one_time_callback(self):
        page=desktop_auth._page('test.apps.googleusercontent.com','a'*64,'state123')
        self.assertIn('https://accounts.google.com/gsi/client',page)
        self.assertIn('/finish/state123',page)
        self.assertIn('a'*64,page)
        self.assertNotIn('client_secret',page)

    def test_loopback_sign_in_and_cancel(self):
        # Actual HTTP receiver; synthetic credentials and no remote requests.
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0))
            port=sock.getsockname()[1]
        origin=f'http://localhost:{port}'
        base=f'http://127.0.0.1:{port}'
        opener=build_opener(ProxyHandler({}))
        profile={'configured':True,'profile':{'name':'Sample','email':'sample@example.test'}}
        challenge={'clientId':'test.apps.googleusercontent.com','nonce':'a'*64}
        def request(path,body=None,good_origin=True):
            headers={'Host':f'localhost:{port}'}
            if body is not None:
                headers.update({'Origin':origin if good_origin else 'https://invalid.test','Content-Type':'application/json'})
            return opener.open(Request(base+path,data=json.dumps(body).encode() if body is not None else None,headers=headers),timeout=5)
        def complete(url):
            state=url.rsplit('/',1)[1]
            with request('/signin/'+state) as response:
                self.assertIn(challenge['nonce'], response.read().decode())
                self.assertEqual(response.headers['Cache-Control'],'no-store')
            with self.assertRaises(HTTPError) as invalid:
                request('/finish/'+state,{'credential':'synthetic'},False)
            self.assertEqual(invalid.exception.code,403)
            with self.assertRaises(HTTPError) as invalid:
                request('/finish/wrong',{'credential':'synthetic'})
            self.assertEqual(invalid.exception.code,404)
            with request('/finish/'+state,{'credential':'synthetic'}) as response:
                self.assertEqual(response.status,200)
        def cancel_in_browser(url):
            state=url.rsplit('/',1)[1]
            with request('/cancel/'+state,{}) as response:
                self.assertEqual(response.status,200)
        with patch.object(desktop_auth,'PORT',port),patch.object(desktop_auth,'ORIGIN',origin),patch.object(desktop_auth,'google_challenge',return_value=challenge),patch.object(desktop_auth,'google_signin') as sign,patch.object(desktop_auth,'cloud_status',return_value={'configured':False}),patch.object(desktop_auth,'_open_browser',side_effect=cancel_in_browser):
            with self.assertRaisesRegex(ValueError,'cancelled'):
                desktop_auth.sign_in()
            self.assertFalse(desktop_auth.cancel_sign_in())
            sign.assert_not_called()
        with patch.object(desktop_auth,'PORT',port),patch.object(desktop_auth,'ORIGIN',origin),patch.object(desktop_auth,'google_challenge',return_value=challenge),patch.object(desktop_auth,'google_signin') as sign,patch.object(desktop_auth,'cloud_status',side_effect=[{},profile]),patch.object(desktop_auth,'_open_browser',side_effect=complete):
            self.assertEqual(desktop_auth.sign_in(),profile)
            sign.assert_called_once_with('synthetic','a'*64,'')
        with patch.object(desktop_auth,'PORT',port),patch.object(desktop_auth,'ORIGIN',origin),patch.object(desktop_auth,'google_challenge',return_value=challenge),patch.object(desktop_auth,'google_signin') as sign,patch.object(desktop_auth,'cloud_status',return_value={}),patch.object(desktop_auth,'_open_browser',side_effect=lambda _: self.assertTrue(desktop_auth.cancel_sign_in())):
            with self.assertRaisesRegex(ValueError,'cancelled'):
                desktop_auth.sign_in()
            sign.assert_not_called()


class CacheTests(unittest.TestCase):
    def test_range_and_bounds(self):
        self.assertEqual(parse_range('bytes=2-5',8),(2,5,True))
        self.assertEqual(parse_range('bytes=-3',8),(5,7,True))
        self.assertEqual(parse_range('',8),(0,7,False))
        for bad in ('bytes=8-','bytes=5-3','bytes=0-1,3-4','bytes=-0'):
            with self.assertRaises(ValueError):parse_range(bad,8)
    def test_cache_account_revision_limit_and_retry(self):
        with tempfile.TemporaryDirectory() as d:
            cache=BlockCache(d,limit=8,block_size=4)
            item={'size':8,'path':'/api/stream/test.bin','revision':'r1'}
            hits=[]
            class Response(io.BytesIO):
                status=206
                def __init__(self,start,end):
                    super().__init__(bytes(range(start,end+1)))
                    self.headers={'Content-Range':f'bytes {start}-{end}/8'}
            def fetch(start,end):hits.append((start,end));return Response(start,end)
            self.assertEqual(cache.read('accountA',item,0,fetch,lambda:True),b'\0\1\2\3')
            cache.read('accountA',item,1,fetch,lambda:True)
            self.assertEqual(len(hits),1)
            cache.read('accountB',item,0,fetch,lambda:True)
            self.assertEqual(len(hits),2)
            cache.read('accountA',{**item,'revision':'r2'},4,fetch,lambda:True)
            self.assertEqual(len(hits),3)
            self.assertLessEqual(sum(p.stat().st_size for p in Path(d).glob('*.bin')),8)
            with self.assertRaises(PermissionError):cache.read('accountA',item,0,fetch,lambda:False)
            failures=[]
            def retry(start,end):
                failures.append(True)
                if len(failures)==1:raise HTTPError('https://example.test',503,'test',{},None)
                return Response(start,end)
            with patch('desktop_stream.time.sleep'):
                cache.read('new-account',item,0,retry,lambda:True)
            self.assertEqual(len(failures),2)
if __name__=='__main__':unittest.main()
