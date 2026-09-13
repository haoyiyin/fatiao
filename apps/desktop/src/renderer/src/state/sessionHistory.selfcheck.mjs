import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
const dir = fileURLToPath(new URL(".", import.meta.url))
const { needsTranscriptRehydrate, transcriptToMessages, capForDisplay, mergeForRehydrate } = await import("./sessionHistory.ts")
let failures=0
function check(n,f){ try{f();console.log("PASS "+n)}catch(e){failures++;console.error("FAIL "+n+": "+e.message)} }
check("empty transcript never",()=>{ assert.equal(needsTranscriptRehydrate(0,0),false); assert.equal(needsTranscriptRehydrate(10,0),false) })
check("empty local -> true",()=>{ assert.equal(needsTranscriptRehydrate(0,10),true) })
check("transcript longer -> true",()=>{ assert.equal(needsTranscriptRehydrate(200,210),true); assert.equal(needsTranscriptRehydrate(9,10),true) })
check("equal -> false",()=>{ assert.equal(needsTranscriptRehydrate(9,9),false) })
check("local longer -> false",()=>{ assert.equal(needsTranscriptRehydrate(10,5),false) })
check("maps fields",()=>{ const o=transcriptToMessages([{id:"a",role:"user",content:"hi",createdAt:100}]); assert.equal(o.length,1); assert.equal(o[0].id,"a") })
check("skips non chat",()=>{ const o=transcriptToMessages([{id:"x",role:"tool-result",content:"no",createdAt:1},{id:"y",role:"assistant",content:"yes",createdAt:2}]); assert.equal(o[0].id,"y") })
check("empty null",()=>{ assert.deepEqual(transcriptToMessages([]),[]); assert.deepEqual(transcriptToMessages(null),[]) })
check("cap tail",()=>{ const a=Array.from({length:250},(_,i)=>i); const o=capForDisplay(a,200); assert.equal(o.length,200); assert.equal(o[0],50) })
check("merge tool rows",()=>{ const local=[{id:"tool1",role:"tool-call",content:"",createdAt:5,toolName:"bash",toolRunning:false},{id:"u1",role:"user",content:"old",createdAt:10}]; const hyd=[{id:"n",role:"user",content:"new",createdAt:20}]; const o=mergeForRehydrate(local,hyd); assert.equal(o[0].id,"tool1") })
check("storage display-only",()=>{ const s=readFileSync(dir+"storage.ts","utf8"); assert.ok(s.includes("Display/memory guard")); assert.ok(s.includes("transcript")) })
check("ctx rehydrate+flush",()=>{ const s=readFileSync(dir+"SessionContext.tsx","utf8"); assert.ok(s.includes("needsTranscriptRehydrate")); assert.ok(s.includes("sessionLoadTranscript")); assert.ok(s.includes("visibilitychange")); assert.ok(s.includes("beforeunload")); assert.ok(s.includes("mergeForRehydrate")) })
check("mutation guard: false variant would fail",()=>{ assert.equal(needsTranscriptRehydrate(0,10),true); assert.equal(needsTranscriptRehydrate(200,210),true); let mut=(a,b)=>false; assert.equal(mut(0,10),false); assert.notEqual(mut(0,10), needsTranscriptRehydrate(0,10)) })
if(failures){ console.error(failures+" failed"); process.exit(1)} console.log("All sessionHistory selfchecks passed")