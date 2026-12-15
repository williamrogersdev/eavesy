// Replay a real project edit using the recorded transcript and sample history.
import { captureStudio } from './studio/capture.mjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from '../../launcher-ui/node_modules/vite/dist/node/index.js';
import assert from 'node:assert/strict';
const { chromium } = createRequire(new URL('../../../web/package.json', import.meta.url))('@playwright/test');
const root = fileURLToPath(new URL('../../launcher-ui/', import.meta.url));
const out = fileURLToPath(new URL('./out/demo/', import.meta.url));
mkdirSync(out, {recursive:true});
const port = Number(process.env.VOICE_PREVIEW_PORT || 15748);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('VOICE_PREVIEW_PORT must be an integer from 1 to 65535');
const server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true } });
const mascot = readFileSync(new URL('../../src-tauri/icons/mascot.svg', import.meta.url)).toString('base64');
const speech = [
  [0.3, 'Hold the shortcut and describe the change.'],
  [3.7, 'Make the sidebar narrower. Move Settings to the bottom. Leave mobile unchanged.'],
  [10, 'Eavesy pairs your words with the window. Choose the design note from yesterday.'],
  [16, 'Copy the prompt into Codex. Check the instructions and the attached context.'],
  [22, 'The sidebar is narrower, Settings is at the bottom, and mobile stays the same.'],
  [28, 'Eavesy Voice.'],
];
const frames = [];
let browser;
try {
  await server.listen();
  console.log('Voice demo', process.pid, root, server.resolvedUrls.local[0]);
  browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_BIN});
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  const shots = await captureStudio(browser);
  const desktop = stage => '<img class="workspace" src="' + shots[1040][stage] + '">';
  const article = desktop(0);
  const studio = name => readFileSync(new URL('./studio/' + name, import.meta.url), 'utf8').trim();
  const patch = studio('changes.css');
  const escape = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const styles = `*{box-sizing:border-box}body{margin:0;color:#16213f;background:#fbf8f1;font:24px system-ui}header,footer{display:flex;align-items:center;justify-content:space-between}header{margin:38px 68px;font-size:30px;font-weight:750}header img{vertical-align:middle;margin-right:14px;width:60px;height:60px}small{font-size:17px;font-weight:700;letter-spacing:2px}main{height:620px;display:flex;gap:50px;align-items:center;justify-content:center}h1{font-size:52px;line-height:1.12;letter-spacing:-2px;margin:15px 0 28px}article{max-width:570px;line-height:1.55}footer{margin:18px 68px 0;font-weight:580;font-size:25px;border-top:1px solid #d7d3ca;padding-top:25px}.workspace,pre,.review{border-radius:26px;overflow:hidden;box-shadow:0 16px 52px #16213f18;border:1px solid #d9d6cd}.workspace{width:1040px;height:490px;border:0}pre{font:23px/1.7 Menlo,monospace;background:#16213f;color:#fbf8f1;padding:46px;white-space:pre-wrap;width:740px}em{font-style:normal;color:#f2b233}mark{background:#f2b233;padding:8px 16px;border-radius:12px;color:#16213f}.review{height:610px;background:#fbf8f1}.hero{text-align:center}.hero img{height:195px}.hero h1{font-size:84px} `;
  const logo = '<img src="data:image/svg+xml;base64,' + mascot + '">';
  async function scene(seconds, content, caption, extra='') {
    await page.setContent(`<style>${styles}${extra}</style><header><div>${logo}Eavesy Voice</div><small>SYNTHETIC VOICE　 /　 SAMPLE PROJECT</small></header><main>${content}</main><footer><div>${caption}</div><small>eavesy.com</small></footer>`);
    await page.evaluate(() => Promise.all([...document.images].map(img=>img.decode())));
    const path = out + frames.length + '.png';
    await page.screenshot({path});
    frames.push([path,seconds]);
  }
  await scene(3.6,article,'Hold　⌘ ⇧ D　in Show & Tell');
  const image = shots[1040][0];
  const lines = speech[1][1].split(/(?<=\.) /);
  await scene(3,article,lines[0]);
  await scene(3.4,article,lines.slice(1).join(' '));
  const panel = await browser.newPage({viewport:{width:510,height:645}});
  await panel.goto(server.resolvedUrls.local[0]+'?mock&signedout');
  await panel.waitForSelector('.ev-history');
  await panel.evaluate(({image,transcript})=>window.__evMock.reviewVoice({
    id:'sample',app_name:'Studio',voice_mode:'showAndTell',voice_note:'## Task\n- ' + transcript,
    screenshot_path:'studio.png',screenshot_data_url:image,
    permissions:{screen:true,accessibility:true},
    references:[{title:'Design review',date:Date.now()-86400000,excerpt:'Desktop navigation width should be 198 px.'}],
  }),{image,transcript:studio('transcript.txt')});
  const ref=panel.getByRole('switch',{name:/Design review/});
  await ref.waitFor();
  for (const chosen of [false,true]) {
    if(chosen) await ref.click();
    const shot = (await panel.screenshot()).toString('base64');
    await scene(3,`<article><small>01　/　SHOW & TELL</small><h1>${chosen?'Include yesterday’s decision.':'Review the window and your words.'}</h1>${chosen?'The design team chose a 198 px sidebar.':'Check the screenshot before sharing it.'}</article><img class="review" src="data:image/png;base64,${shot}">`,'You choose which references travel with the prompt.');
  }
  await panel.getByRole('button',{name:/Copy for Agent/}).click();
  await panel.waitForFunction(()=>window.__evMock.copiedText);
  const text=await panel.evaluate(()=>window.__evMock.copiedText);
  assert.match(text,/198 px/);
  assert.ok(text.includes(studio('transcript.txt')));
  writeFileSync(out+'prompt.txt',text);
  await scene(3,'<article><small>02　/　COPY FOR AGENT</small><h1>Paste the request into Codex.</h1>The design note supplies the exact width.</article><pre>'+escape(text)+'</pre>','Review the prompt before sending it.');
  const code = patch.split('\n');
  const edit = '<article><small>03　/　CODEX EDIT REPLAY</small><h1>Change desktop only.</h1>studio/changes.css</article>';
  const reveal = Math.max(1, Math.round(30 / Math.max(1,code.length - 1)));
  assert.ok((code.length-1)*reveal < 75, 'CSS reveal exceeds the three-second slot');
  for (let i=1; i<=code.length; i++) {
    const diff = code.slice(0,i).map(line => '+ ' + line).join('\n');
    const ticks = i===code.length ? 75 - (i-1)*reveal : reveal;
    await scene(ticks / 25,edit+'<pre style="height:270px"><em>'+escape(diff)+'</em></pre>','The new rules apply at 800 px and wider.');
  }
  await scene(1.2,article,'Before　 ·　 300 px sidebar');
  await scene(3.2,desktop(1),'After　 ·　 198 px sidebar　 ·　 Settings at the bottom');
  await scene(1.6,'<img style="width:890px" class="review" src="'+shots[1040][1]+'"><img class="review" src="'+shots[390][1]+'">','Mobile stayed identical at 390 px and 799 px.','img.review:first-child{height:auto}');
  await scene(2,'<div class="hero">'+logo+'<h1>Eavesy Voice</h1><mark>Free on Mac</mark></div>','Hold　⌘ ⇧ D　to talk.');
} finally {
  await browser?.close();
  await server.close();
}
assert.equal(frames.reduce((sum,[,seconds])=>sum+Math.round(seconds*25),0),750);
const manifest=frames.map(([path,duration])=>"file '"+path+"'\nduration "+duration+"\n").join('')+"file '"+frames.at(-1)[0]+"'\n";
writeFileSync(out+'frames.txt',manifest);
const args=['-loglevel','error','-y','-f','concat','-safe','0','-i',out+'frames.txt'];
const filters=[];
speech.forEach(([seconds,text],i)=>{
  const path=out+i+'.aiff';
  execFileSync('say',['-v','Samantha','-r','180','-o',path,text]);
  args.push('-i',path);
  filters.push('['+(i+1)+':a]adelay='+Math.round(seconds*1000)+':all=1[a'+i+']');
});
filters.push(speech.map((_,i)=>'[a'+i+']').join('')+'amix=inputs='+speech.length+':normalize=0,apad[a]');
execFileSync(process.env.FFMPEG || 'ffmpeg',[...args,'-filter_complex',filters.join(';'),'-map','0:v','-map','[a]','-t','30','-vf','fps=25,format=yuv420p','-c:v','libx264','-threads','2','-preset','veryfast','-crf','18','-c:a','aac','-movflags','+faststart',out+'voice.mp4']);
