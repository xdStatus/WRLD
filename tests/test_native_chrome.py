"""Regression checks for WRLD's frameless native chrome and direct startup."""
from pathlib import Path
import re
import shutil
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]
NATIVE = (ROOT / 'native.py').read_text(encoding='utf-8')
HTML = (ROOT / 'web' / 'index.html').read_text(encoding='utf-8')
MARKUP = HTML.split('<body>', 1)[1].split('<script>', 1)[0]


class NativeChromeContractTests(unittest.TestCase):
    def test_frameless_window_stays_left_and_cannot_be_dragged(self):
        self.assertIn('frameless=True', NATIVE)
        self.assertIn('easy_drag=False', NATIVE)
        self.assertIn("api.display_layout(True)", NATIVE)
        self.assertIn('u.MoveWindow(hwnd,layout.x,layout.y,layout.width,layout.height,True)', NATIVE)
        self.assertNotIn('pywebview-drag-region', MARKUP)
        self.assertIn('class="window-drag-strip" aria-hidden="true"', MARKUP)
        self.assertIn('pointer-events:none!important', HTML)
        self.assertNotIn('title="Drag window"', MARKUP)
        self.assertNotIn('class="app pywebview-drag-region"', MARKUP)

    def test_always_on_top_button_and_native_toggle(self):
        self.assertIn('id="alwaysOnTopBtn"', MARKUP)
        self.assertIn('class="header-actions"', MARKUP)
        self.assertIn('aria-pressed="false"', MARKUP)
        self.assertIn("api.set_always_on_top(enabled)", HTML)
        self.assertIn("btn.setAttribute('aria-pressed',String(active))", HTML)
        self.assertIn('.header-settings.always-on-top-toggle[aria-pressed="true"]', HTML)
        self.assertIn('def set_always_on_top(self, enabled):', NATIVE)
        self.assertIn('user32.SetWindowPos(', NATIVE)
        self.assertIn('ctypes.c_void_p(-1 if enabled else -2)', NATIVE)
        self.assertIn('0, 0, 0, 0, 0x0013', NATIVE)

    def test_matching_header_icons(self):
        self.assertIn('class="pin-head"', MARKUP)
        self.assertIn('rotate(35 12 12)', MARKUP)
        self.assertIn('M6 12h12', MARKUP)
        self.assertIn('r="3.1"', MARKUP)
        self.assertNotIn('wrldDesktopGearSpin', HTML)
        self.assertIn('.header-actions .header-settings:focus-visible', HTML)

    def test_topmost_preserved_during_display_scale_changes(self):
        resize_method = NATIVE.split('def _move_to(hwnd, layout):', 1)[1].split('def version_info(', 1)[0]
        self.assertIn('u.MoveWindow(hwnd,layout.x,layout.y,layout.width,layout.height,True)', resize_method)
        self.assertIn('if u.IsIconic(hwnd): return False', resize_method)
        self.assertNotIn('set_always_on_top(', resize_method)
        self.assertNotIn('SetWindowPos(', resize_method)
        self.assertIn('if(alwaysOnTopBusy)return;', HTML)
        self.assertIn('btn.disabled=true;', HTML)
        self.assertIn('btn.disabled=false', HTML)

    def test_native_window_has_square_flush_edges(self):
        self.assertIn('easy_drag=False, shadow=False', NATIVE)
        self.assertIn('DWMWCP_DONOTROUND', NATIVE)
        self.assertIn('DwmSetWindowAttribute(', NATIVE)
        self.assertIn('hwnd, 33, ctypes.byref(dwm_corner_preference)', NATIVE)
        self.assertIn('api.display_layout(True)', NATIVE)

    def test_frameless_header_minimize_button(self):
        # Legacy Windows title-bar chrome stays absent, but the slim WRLD
        # header now has one explicit minimize button.
        for element_id in ('winMin', 'winMax', 'winClose', 'windowChrome'):
            self.assertNotIn('id="' + element_id + '"', MARKUP)
        self.assertEqual(MARKUP.count('id="minimizeBtn"'), 1)
        self.assertIn('aria-label="Minimize WRLD"', MARKUP)
        self.assertIn("api.window_action('minimize')", HTML)
        self.assertIn('.header-settings.minimize-toggle svg{animation:none;', HTML)
        self.assertIn("document.body.classList.add('native-shell')", HTML)
        self.assertIn("if(e.key==='F11')", HTML)
        self.assertIn("if action == 'minimize':", NATIVE)
        self.assertIn("win.minimize()", NATIVE)
        for action in ('minimize', 'maximize', 'close'):
            self.assertIn("'" + action + "'", NATIVE)

    def test_audio_reactive_removed_including_processing(self):
        self.assertNotRegex(HTML, re.compile(
            r'visualiz|wrld-reactive|reactiveResize|reactivePanel|wrld-player-wide|'
            r'(?<!Offline)AudioContext|createAnalyser|createMediaElementSource|ensureAudioAnalysis|'
            r'wrld-visual-mode|wrld-viz-mode|setPlayerWide|viz-mode|viz-status',
            re.IGNORECASE))
        self.assertNotIn('set_visualizer_expanded', NATIVE)
        self.assertNotIn('self._expanded', NATIVE)
        self.assertIn('calculate_layout(work,dpi,scale)', NATIVE)
        self.assertIn('width:min(100vw,var(--wrld-column,400px))!important;', HTML)
        self.assertIn('margin-left:0!important;margin-right:0!important;', HTML)
        self.assertIn('height:215px;min-height:215px;padding:23px 13px', HTML)
        self.assertIn('#starfield{left:0;right:0;width:100vw!important', HTML)
        self.assertIn('const sceneWidth=Math.max(1,canvas.clientWidth);', HTML)
        self.assertIn('if(stars.length&&width===sceneWidth&&height===sceneHeight&&dpr===nextDpr)return;', HTML)
        self.assertIn("audio.addEventListener('play',syncTrackUI)", HTML)
        self.assertIn('await audio.play()', HTML)
        self.assertIn('applyVolumeEnvelope()', HTML)

    def test_playback_status_retained_in_main_player(self):
        self.assertIn(" $('playerDock').classList.toggle('is-playing',playing);", HTML)
        self.assertIn(" $('playBtn').setAttribute('aria-label',playing?'Pause':'Play');", HTML)

    def test_queue_and_window_controls_remain_available(self):
        for element in ('openQueueButton', 'queueGrip', 'queueDrawer', 'alwaysOnTopBtn', 'minimizeBtn'):
            self.assertEqual(MARKUP.count(f'id="{element}"'), 1)

    def test_monochrome_library_actions(self):
        self.assertNotIn('<svg viewBox="0 0 16 16"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg>', MARKUP)
        self.assertIn('id="shuffleAllBtn"', MARKUP)
        self.assertNotIn('id="newPlaylistBtn"', MARKUP)
        self.assertNotIn("$('newPlaylistBtn')", HTML)
        self.assertIn('background:rgba(160,160,160,.18)', HTML)
        self.assertIn('background:rgba(180,180,180,.26)', HTML)
        self.assertIn('id=\'createPlaylistCard\'', HTML)

    def test_monochrome_tab_switches(self):
        self.assertIn('.wrld-outgoing-row.song{background:#121212;display:grid}', HTML)
        self.assertIn('.wrld-outgoing-row.playlist-card{background:#121212}', HTML)
        self.assertIn('background:radial-gradient(circle,#191919,#080808 80%)', HTML)
        self.assertNotIn('rgba(28,36,57,.5)', HTML)
        self.assertNotIn('.wrld-outgoing-row.song{background:#11131a', HTML)

    def test_now_playing_title_stays_with_heading(self):
        self.assertIn('class="now-playing-section"', MARKUP)
        self.assertIn('class="now-track-details"', MARKUP)
        self.assertIn('class="now-title" id="nowTitle"', MARKUP)
        self.assertIn('.now-playing-section{display:flex;flex-direction:column;flex:0 0 auto;', HTML)
        self.assertIn('body:not(.wrld-settings-open) .side{flex-shrink:0}', HTML)

    def test_player_space_reserved(self):
        self.assertIn("body:not(.wrld-settings-open){\n  --wrld-player-reserve:228px;", HTML)
        self.assertIn('padding-bottom:var(--wrld-player-reserve)!important;', HTML)
        self.assertIn('margin-top:0;margin-bottom:0;', HTML)
        self.assertIn('height:auto!important;min-height:0;flex:1 1 auto;', HTML)
        self.assertIn('body:not(.wrld-settings-open) .main{', HTML)

    def test_white_progress_bars_and_clear_player_dock(self):
        self.assertIn('background:radial-gradient(circle at 50% 45%,rgba(27,27,27,.22),rgba(5,5,5,.46) 80%)!important;', HTML)
        self.assertIn('background:linear-gradient(90deg,#ededed,#fff 72%,#fff);', HTML)
        self.assertIn('background:linear-gradient(90deg,#fff var(--progress,0%),rgba(255,255,255,.20) 0);', HTML)
        self.assertIn('#playerDock .volume-shell input::-moz-range-progress{background:#fff}', HTML)
        self.assertNotIn('#b6c4ff', HTML)
        self.assertNotIn('#c9d4ff', HTML)

    def test_up_next_queue_slides_above_fixed_player(self):
        self.assertIn('body:not(.wrld-settings-open) #queueDrawer.queue-drawer{', HTML)
        self.assertIn('position:fixed;left:12px;right:auto;bottom:225px;top:auto;', HTML)
        self.assertIn('body.wrld-queue-open:not(.wrld-settings-open) #queueDrawer.queue-drawer{', HTML)
        self.assertIn("document.body.appendChild($('queueDrawer'));", HTML)
        self.assertIn("document.body.classList.toggle('wrld-queue-open',queueOpen);", HTML)
        self.assertIn('max-height:min(38vh,390px);overflow-y:auto;', HTML)
        self.assertIn("if(queueOpen)renderQueue();", HTML)
        self.assertIn("drawer.inert=!queueOpen;", HTML)

    def test_offscreen_constellation_artwork_is_reclaimed(self):
        self.assertIn('function observeSongArtwork(){', HTML)
        self.assertIn('new IntersectionObserver(entries=>{', HTML)
        self.assertIn("rootMargin:'350px 0px 350px 0px'", HTML)
        self.assertIn('else if(art.firstElementChild)art.replaceChildren();', HTML)
        self.assertIn('    observeSongArtwork();', HTML)
        self.assertIn('art.innerHTML=svg;', HTML)
        self.assertNotIn('${constellationArtwork(t.id)}</div>', HTML)

    def test_offscreen_visual_effects_pause_without_quality_loss(self):
        self.assertIn('if(starFrame)cancelAnimationFrame(starFrame);', HTML)
        self.assertIn('canvas.width=1;canvas.height=1;', HTML)
        self.assertIn('const frameMs=1000/STAR_FPS;', HTML)
        self.assertNotIn('document.hasFocus()?STAR_FPS:5', HTML)
        self.assertIn('if(nextPaint&&t+0.5<nextPaint)return;', HTML)
        self.assertIn('if(document.hidden)return; // A deferred resize', HTML)
        self.assertIn('lastPaint=nextPaint=0;', HTML)
        self.assertIn('if(audio.paused||document.hidden)return;', HTML)
        self.assertIn('if(progressFrame)cancelAnimationFrame(progressFrame);', HTML)
        self.assertIn('sceneWidth/starSceneWidth,sy=sceneHeight/starSceneHeight', HTML)

    @unittest.skipUnless(shutil.which("node"), "Node is needed to simulate animation frames")
    def test_starfield_cadence_when_visible_and_minimized(self):
        script = r"""
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync('web/index.html','utf8');
const init=html.slice(html.indexOf('function initStarfield(){'),html.indexOf('initStarfield();updateProgress();'));
function simulation(hz){
 let focused=true,hidden=false,rafId=0,time=0,timerId=0;
 const frames=new Map(),timers=new Map(),events={},winEvents={};
 const grad={addColorStop(){}},ctx=new Proxy({createRadialGradient:()=>grad,createLinearGradient:()=>grad},{get:(o,k)=>k in o?o[k]:()=>{},set:(o,k,v)=>(o[k]=v,true)});
 const canvas={width:300,height:150,clientWidth:400,getContext:()=>ctx};
 const button={addEventListener(){},classList:{remove(){},add(){}}};
 const doc={get hidden(){return hidden},hasFocus:()=>focused,createElement:()=>({getContext:()=>ctx}),addEventListener:(k,f)=>events[k]=f};
 const win={innerHeight:1080,devicePixelRatio:1,addEventListener:(k,f)=>winEvents[k]=f};
 const sandbox={document:doc,window:win,performance:{now:()=>time},
  requestAnimationFrame:f=>{frames.set(++rafId,f);return rafId},
  cancelAnimationFrame:id=>frames.delete(id),setTimeout:f=>{timers.set(++timerId,f);return timerId},clearTimeout:id=>timers.delete(id),
  $:id=>id==='starfield'?canvas:button,toast:m=>{throw Error(m)}};
 vm.runInNewContext(init+'\ninitStarfield();',sandbox);
 const status=()=>win.__wrldStarStatus();
 function tick(seconds){for(let n=0;n<Math.round(hz*seconds);n++){time+=1000/hz;const callbacks=[...frames.values()];frames.clear();callbacks.forEach(f=>f(time));}}
 tick(4);const focusedFPS=status().frames/4;
 const initial=status().frames;focused=false;tick(4);const unfocusedFPS=(status().frames-initial)/4;
 assert(Math.abs(focusedFPS-25)<=.25,'focused fps '+focusedFPS);assert(Math.abs(unfocusedFPS-25)<=.25,'unfocused fps '+unfocusedFPS);
 const count=status().numberOfStars, x=status().firstStarX, before=status().frames;
 hidden=true;events.visibilitychange();assert.equal(frames.size,0);assert.equal(canvas.width,1);assert.equal(canvas.height,1);
 winEvents.resize();[...timers.values()].forEach(f=>f());assert.equal(canvas.width,1,'hidden size');
 tick(3);assert.equal(status().frames,before);assert.equal(status().firstStarX,x);
 hidden=false;events.visibilitychange();assert.equal(canvas.width,400);assert.equal(canvas.height,1080);assert.equal(status().numberOfStars,count);assert.equal(status().firstStarX,x);
 tick(4);const resumedFPS=(status().frames-before)/4;assert(Math.abs(resumedFPS-25)<=.25);
 console.log(hz+'Hz: '+focusedFPS+' focused, '+unfocusedFPS+' unfocused, 0 hidden, '+resumedFPS+' resumed');
}
for(const hz of [60,120,144])simulation(hz);
"""
        result = subprocess.run(["node", "-"], cwd=ROOT, input=script, text=True,
                                capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_background_stars_have_defined_cores_and_tighter_halos(self):
        self.assertIn("g.addColorStop(.13,'rgba(255,255,255,1)');", HTML)
        self.assertIn("g.addColorStop(.34,'rgba(255,255,255,.16)');", HTML)
        self.assertIn("g.addColorStop(.58,'rgba(255,255,255,.035)');", HTML)
        self.assertIn('const radius=star.bright?star.r*3.7:star.r*3.3;', HTML)

    def test_integrated_player_dock(self):
        self.assertIn('body:not(.wrld-settings-open) #playerDock.player.glass{', HTML)
        self.assertIn('border:0!important;border-top:1px solid rgba(255,255,255,.16)!important;', HTML)
        self.assertIn('border-radius:14px 14px 0 0!important;', HTML)
        self.assertIn('left:0;right:0;bottom:0;', HTML)

    def test_settings_owns_full_workspace(self):
        self.assertIn("document.body.classList.toggle('wrld-settings-open',view==='settings')", HTML)
        self.assertIn('body.wrld-settings-open #playerDock{display:none!important}', HTML)
        self.assertIn('body.wrld-settings-open .side,', HTML)
        self.assertIn('body.wrld-settings-open #settingsPanel{display:flex', HTML)
        self.assertIn("if(state.view==='settings')setView(musicViewBeforeSettings)", HTML)



if __name__ == '__main__':
    unittest.main()
