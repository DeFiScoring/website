// Focus and print checks for C5, C9 and C14 (group C2). usage: node C2.focus.cjs <repository root>
// Every listed action is done by keyboard; PASS when focus then sits on the expected element.
"use strict";
const path=require("path"),fs=require("fs");const {pathToFileURL}=require("url");
const root=path.resolve(process.argv[2]);const H=require(path.join(root,"test/browser-harness.cjs"));const {chromium}=require("playwright");
const RQ={fill:["What needs to change (required, sent to Analyst 2)","text"]},PQ={fill:["What should the preparer change? (required)","text"]};
const A=[ // name, board, width, query, setup, action, expected id
["Desk: retry loading the queue","V19Desk",1440,"",["Queue fails"],"Retry loading the queue","q19"],
["Desk: approve R-118 d2","V19Desk",1440,"",[],"Approve R-118 d2","out19"],
["Desk: send a change request","V19Desk",1440,"",["Request changes",RQ],"Send request","out19"],
["Desk: cancel the form","V19Desk",1440,"",["Request changes"],"Cancel","act19-changes"],
["Desk: reload after a conflict","V19Desk",1440,"",["Conflict on approve","Approve R-118 d2"],"Reload item and see their comment","their19"],
["Desk: draft to private note","V19Desk",1440,"",["Conflict on approve","Request changes",RQ,"Send request","Reload item and see their comment"],"Add my draft as a private note","nl19"],
["Desk: add a private note","V19Desk",1440,"",["Private notes",{fill:["Add a private note","n"]}],"Add note","note19"],
["Library: retry","V19Library",1440,"",["Library unavailable"],"Retry","sr19"],
["Library: clear search","V19Library",1440,"",[{fill:["Report, book or digest","zzz"]}],"Clear search and filters","ls19"],
["Library: load archived key","V19Library",1440,"",["R-116","Verify on this device"],"Load archived public key KEY-2025-B from [KEY ARCHIVE LOCATION]","vr19"],
["Library: withdraw link","V19Library",1440,"",["Delivery receipts"],"Withdraw link LK-118-2","wd19"],
["Recipient: request a new link","V19Phone",390,"scenario=expired",[],"Request a new link","rn19"],
["Recipient: ask for access","V19Phone",390,"scenario=revoked",[],"Ask Reviewer 1 for access","rn19"],
["Recipient: back to screen view","V19Phone",390,"scenario=print",[],"Back to screen view","bar19"],
["Print: retry render","K4BPrint",1440,"scenario=failed",[],"Retry render","job-now"],
["Print: third failed render","K4BPrint",1440,"scenario=failed",["Fails again","Retry render"],"Retry render","job-now"],
["Print: hand to Reviewer 1","K4BPrint",1440,"scenario=failed",["Fails again","Retry render","Retry render"],"Hand job to Reviewer 1","job-now"],
["Report phone: preview an empty draft","K4BReportPhone",390,"scenario=empty",[],"Preview report","rp"],
["Report phone: render","K4BReportPhone",390,"view=print",[],"Render print layout","job-now"],
["Report phone: retry render","K4BReportPhone",390,"scenario=failed&view=print",[],"Retry render","job-now"],
["Templates: use for draft","K4BTemplates",1440,"",[],"Use for draft d1","use-now"],
["Templates: undo","K4BTemplates",1440,"",["Use for draft d1"],"Undo in draft d1","use-now"],
["Templates: save","K4BTemplates",1440,"",[],"Save as house template","use-now"],
["Review phone: queue try again","K4CReviewPhone",390,"",["Queue fails"],"Try again","k4cq0"],
["Review phone: send request","K4CReviewPhone",390,"",["Request changes",PQ],"Send back to Analyst 2","k4cout"],
["Review phone: conflict on send","K4CReviewPhone",390,"",["Conflict","Request changes",PQ],"Send back to Analyst 2","k4cout"],
["Review phone: reload after a conflict","K4CReviewPhone",390,"",["Conflict","Request changes",PQ,"Send back to Analyst 2"],"Reload item and see their comment","k4ctheir"],
["Review phone: library try again","K4CReviewPhone",390,"",["Library","Library fails"],"Try again","k4ccount"],
["Review phone: clear search","K4CReviewPhone",390,"",["Library","No results"],"Clear search and filters","k4ccount"],
["Review phone: assign","K4CReviewPhone",390,"",["Assign","Select all"],"Assign 3 in Book North to Analyst 2","k4cact"],
["Review phone: switch book","K4CReviewPhone",390,"",["Assign"],"Book Harbor · C-021","button Book Harbor · C-021"],
["Review phone: batch retry","K4CReviewPhone",390,"",["Partner","Submit batch BJ-0008"],"Retry with the same key","k4cbatch"],
["Review phone: history try again","K4CReviewPhone",390,"",["Partner","History fails"],"Try again","k4chist"],
];
const url=(b,q)=>pathToFileURL(path.join(root,"prototype/713/pass3",b+".html")).href+(q?"?"+q:"");
(async()=>{const b=await chromium.launch(H.chromiumLaunchOptions());const c=await b.newContext();await c.route(/^https?:/,r=>r.abort());await c.addInitScript(()=>{window.print=()=>{}});
let bad=0;const say=(ok,n,x)=>{if(!ok)bad++;console.log((ok?"PASS":"FAIL")+"  "+n+"  "+x)};
const key=async(p,s)=>{if(s.fill)return p.getByLabel(s.fill[0],{exact:true}).fill(s.fill[1]);const e=p.getByRole("button",{name:s,exact:true}).or(p.getByRole("tab",{name:s,exact:true})).first();await e.focus();await p.keyboard.press("Enter");await p.waitForTimeout(40)};
for(const[n,bd,w,q,setup,act,want]of A){const p=await c.newPage();p.setDefaultTimeout(2500);await p.setViewportSize({width:w,height:844});let got="";
 try{await p.goto(url(bd,q));const onload=await p.evaluate(()=>document.activeElement===document.body);for(const s of setup)await key(p,s);await key(p,act);await p.waitForTimeout(100);
 got=await p.evaluate(()=>{const e=document.activeElement;return e===document.body?"BODY":(e.id||e.localName+" "+e.textContent.trim().slice(0,40))});say(got===want&&onload,"C14 "+n,"focus on "+got)}catch(e){say(false,"C14 "+n,e.message.split("\n")[0])}await p.close()}
// What reaches paper: text that is visible with print media on.
const P=[["Recipient print layout","V19Phone",390,"scenario=print",[],["R-118 d2 · approved report","0.9375","P-02 · Unavailable.","P-03 · Excluded.","Online access ends 22 Dec 2026"],["Active link","Back to screen view","All prototype screens","Hub"]],
["Desk print, A4","K4BPrint",1440,"",[],["Exceptions-only packet","1.0625","Evidence appendix","page 2 of 2","no client access or expiry"],["Scenario Rendered","State table","Render job"]],
["Desk print, stale","K4BPrint",1440,"scenario=stale",[],["P-01 values withheld","not a current value"],["10,625","USD 8,000"]],
["Desk print, Viewer","K4BPrint",1440,"scenario=denied",[],["The Viewer role cannot render"],["1.25","C-017"]],
["Phone print, rendered","K4BReportPhone",390,"view=print",["Render print layout"],["Exceptions-only packet","1.0625","page 2 of 2"],["Template","Print layout job"]],
["Phone print, restricted","K4BReportPhone",390,"",["Restricted exceptions-only Coverage exceptions and evidence only Viewer-safe · no values beyond exceptions","Print job","Render print layout"],["Coverage exceptions","page 1 of 1"],["1.25","8,000","Executive summary"]],
["Phone print, not rendered","K4BReportPhone",390,"view=print",[],["Not rendered."],["1.25"]]];
for(const[n,bd,w,q,setup,has,not]of P){const p=await c.newPage();p.setDefaultTimeout(2500);await p.setViewportSize({width:w,height:844});try{await p.goto(url(bd,q));for(const s of setup)await key(p,s);await p.emulateMedia({media:"print"});const t=await p.evaluate(()=>document.body.innerText.replace(/\s+/g," "));const f=[...has.filter(x=>!t.includes(x)).map(x=>"missing "+x),...not.filter(x=>t.includes(x)).map(x=>"printed "+x)];say(!f.length,"C5 "+n,f.join("; "));
 if(process.env.PDF)await p.pdf({path:path.join(process.env.PDF,n.replace(/\W+/g,"_")+".pdf"),preferCSSPageSize:true,format:"A4"})}catch(e){say(false,"C5 "+n,e.message.split("\n")[0])}await p.close()}
// The files themselves.
for(const[n,setup,has,not]of[["restricted",["Restricted exceptions-only Coverage exceptions and evidence only Viewer-safe · no values beyond exceptions","Print job"],["P-02,unavailable"],["P-01","1.25","8000"]],["stale",["Stale 12:02","Print job"],["P-01,stale,,,"],["1.25","8000"]],["standard",["Print job"],["P-01,observed_provisional,1.25,8000,"],[]]]){const p=await c.newPage();p.setDefaultTimeout(2500);try{await p.goto(url("K4BReportPhone",""));for(const s of setup)await key(p,s);const t=await p.evaluate(async()=>{const o=[];for(const a of document.querySelectorAll("a[download]"))o.push(await(await fetch(a.href)).text());return o});const f=[];if(t.length!==2)f.push("files "+t.length);for(const x of has)if(!(t[0]||"").includes(x))f.push("missing "+x);for(const x of not)if(t.join().includes(x))f.push("exported "+x);say(!f.length,"C9 "+n+" export files",f.join("; "))}catch(e){say(false,"C9 "+n,e.message.split("\n")[0])}await p.close()}
{const p=await c.newPage();await p.goto(url("K4BReportPhone","scenario=empty&view=print"));const k=await p.locator("a[download]").count();say(k===0,"C9 empty draft has no export links",k+" links")}
await b.close();console.log(bad+" failed");process.exit(bad?1:0)})();
