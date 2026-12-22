// Subject script executed against a minimal DOM adapter. This is not a browser,
// screen-reader, reflow, focus-order or production test.
const fs=require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict'), path=require('node:path');
const html=fs.readFileSync(path.join(__dirname,'journeys.html'),'utf8');
let active, assertions=0;
function check(ok,message){assert.ok(ok,message);assertions++}
class Element {
  constructor(id){this.id=id;this.children=[];this.attributes={};this.listeners={};this.classList={toggle(){}};this.value='';this.textContent='';this.hidden=false;this.disabled=false;this.checked=false;this.open=false;this.dataset={};}
  addEventListener(k,f){this.listeners[k]=f}
  setAttribute(k,v){this.attributes[k]=v}
  removeAttribute(k){delete this.attributes[k]}
  append(el){this.children.push(el)}
  focus(){active=this.id}
  click(){if(!this.disabled){this.onclick?.();this.listeners.click?.()}}
  change(v){this.value=v;this.onchange?.();this.listeners.change?.()}
}
const elements=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new Element(m[1])]));
const $=id=>elements[id];
$('sub-state').value='ready';$('scope').value='missing';$('host').value='internal';$('ai-state').value='ready';$('trust-state').value='stopped';
const nav=['subscription','assistant','trust'].map(id=>Object.assign(new Element(id+'-link'),{hash:'#'+id}));
const help=[...html.matchAll(/data-help="([^"]+)"/g)].map(m=>Object.assign(new Element('help'),{dataset:{help:m[1]}}));
const context={document:{getElementById:$,createElement:()=>new Element('step'),querySelectorAll:s=>s==='nav a'?nav:s==='#steps button'?$('steps').children:s==='[data-help]'?help:[]},location:{hash:''},window:{addEventListener(){}}};
vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],context);
for(const s of ['loading','empty','partial','stale','denied','offline','error']){$('sub-state').change(s);check($('sub-submit').disabled,'request guarded '+s)}
for(let i=0;i<8;i++){$('steps').children[i].click();$('sub-submit').click();let first=$('receipt').textContent;$('sub-retry').click();check(first.includes('SIM-U')&&first===$('receipt').textContent,'one receipt '+i);check($('announcement').textContent.includes('Duplicate'),'duplicate '+i)}
$('suspend').click();check($('report-access').textContent.includes('new client issuance'),'suspended');
$('restore').click();check($('access-status').textContent.includes('Active'),'restored');
$('cancel').click();check($('access-status').textContent.includes('Ended'),'ended');
$('explain').click();check($('ai-message').textContent.includes('Missing scope'),'missing scope');
$('return-ai').click();check(active==='scope','return requests focus');
$('scope').change('supported');$('explain').click();check($('ai-message').textContent.includes('Consent required'),'consent');
$('consent').checked=true;
for(const s of ['loading','empty','partial','stale','denied','offline','error','contradiction','personal']){$('ai-state').change(s);$('explain').click();check($('evidence-detail').hidden,'no draft '+s)}
$('handoff').click();check($('review-log').textContent.includes('no approved rating'),'human review');
$('ai-state').change('ready');$('explain').click();check(!$('evidence-detail').hidden,'evidence shown');
$('withdraw').click();check($('evidence-detail').hidden&&!$('consent').checked,'withdraw');
$('consent').checked=true;$('host').change('external');$('explain').click();check($('ai-message').textContent.includes('Nothing disclosed'),'external excluded');
$('host').change('internal');$('scope').change('unsupported');$('explain').click();check($('ai-message').textContent.includes('Unsupported'),'unsupported');
for(const s of ['stopped','unknown','healthy','403','404','offline','stale','quota','unsupported','unavailable','superseded']){$('trust-state').change(s);check($('current-score').textContent.includes(s==='healthy'?'not a current rating':'Paused'),'no live score '+s)}
$('recover').click();check($('correction').textContent.includes('cannot be recalled'),'replacement');
$('trust-state').change('403');$('recover').click();check($('trust-state').value==='unknown'&&active==='trust-title','safe return');
$('trust-state').change('stopped');check($('site-health').textContent.includes('Operational')&&$('feed-health').textContent.includes('Interrupted'),'interruption distinct');
console.log(assertions+' logic assertions passed (minimal DOM adapter, not a browser).');
