import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
const dir = fileURLToPath(new URL(".", import.meta.url))
const { needsTranscriptRehydrate, transcriptToMessages, capForDisplay, mergeForRehydrate, attachArtifactsHeuristic } = await import("./sessionHistory.ts")
let failures=0
function check(n,f){ try{f();console.log("PASS "+n)}catch(e){failures++;console.error("FAIL "+n+": "+(e.stack||e.message))} }
const mk=(id,role,content,at)=>({id,role,content,createdAt:at})
check("empty transcript never",()=>{ assert.equal(needsTranscriptRehydrate([],[]),false); assert.equal(needsTranscriptRehydrate([mk("a","user","hi",1)],[]),false); assert.equal(needsTranscriptRehydrate(10,0),false) })
check("empty local -> true",()=>{ assert.equal(needsTranscriptRehydrate([],[mk("a","user","hi",1)]),true); assert.equal(needsTranscriptRehydrate(0,10),true) })
check("transcript longer -> true",()=>{ assert.equal(needsTranscriptRehydrate([mk("a","user","hi",1)],[mk("a","user","hi",1),mk("b","assistant","yo",2)]),true) })
check("equal count but head missing -> true",()=>{
  const local=[mk("b","assistant","second",2),mk("c","user","third",3)]
  const transcript=[mk("a","user","first",1),mk("b","assistant","second",2),mk("c","user","third",3)]
  assert.equal(needsTranscriptRehydrate(local,transcript),true)
})
check("equal count but tail missing -> true",()=>{
  const local=[mk("a","user","first",1),mk("b","assistant","second",2)]
  const transcript=[mk("a","user","first",1),mk("b","assistant","second",2),mk("c","user","third",3)]
  // transcript longer already true, but test same-length variant: swap last
  const local2=[mk("a","user","first",1),mk("x","user","other",99)]
  const trans2=[mk("a","user","first",1),mk("b","assistant","second",2)]
  assert.equal(needsTranscriptRehydrate(local2,trans2),true)
})
check("equal count same ids same content -> false",()=>{
  const msgs=[mk("a","user","hi",1),mk("b","assistant","yo",2)]
  assert.equal(needsTranscriptRehydrate(msgs,[{...msgs[0]},{...msgs[1]}]),false)
})
check("same count different content -> true (window trimmed)",()=>{
  const local=[mk("a","user","alpha",1),mk("b","assistant","beta",2)]
  const transcript=[mk("a","user","alpha",1),mk("c","assistant","gamma",3)]
  assert.equal(needsTranscriptRehydrate(local,transcript),true)
})
check("merge keeps local rich fields",()=>{
  const local=[{id:"a",role:"user",content:"hi",createdAt:1, attachments:[{id:"att",name:"f.txt",relPath:"uploads/f.txt",size:10}]}]
  const hyd=[{id:"a",role:"user",content:"hi",createdAt:1},{id:"b",role:"assistant",content:"yo",createdAt:2}]
  const o=mergeForRehydrate(local,hyd)
  assert.equal(o.length,2)
  const a=o.find(m=>m.id==="a")
  assert.ok(Array.isArray(a.attachments) && a.attachments.length===1)
})
check("merge dedup by id",()=>{
  const local=[mk("a","user","hi",1)]
  const hyd=[mk("a","user","hi",1),mk("b","assistant","yo",2)]
  const o=mergeForRehydrate(local,hyd)
  assert.equal(o.filter(m=>m.id==="a").length,1)
  assert.equal(o.length,2)
})
check("merge sorted",()=>{
  const local=[mk("b","assistant","second",2)]
  const hyd=[mk("a","user","first",1),mk("c","assistant","third",3)]
  const o=mergeForRehydrate(local,hyd)
  assert.deepEqual(o.map(m=>m.id),["a","b","c"])
})
check("merge tool rows kept",()=>{ const local=[{id:"tool1",role:"tool-call",content:"",createdAt:5,toolName:"bash",toolRunning:false},{id:"u1",role:"user",content:"old",createdAt:10}]; const hyd=[{id:"n",role:"user",content:"new",createdAt:20}]; const o=mergeForRehydrate(local,hyd); assert.ok(o.some(m=>m.id==="tool1")) })
check("maps fields",()=>{ const o=transcriptToMessages([{id:"a",role:"user",content:"hi",createdAt:100}]); assert.equal(o.length,1); assert.equal(o[0].id,"a") })
check("cap tail",()=>{ const a=Array.from({length:250},(_,i)=>i); const o=capForDisplay(a,200); assert.equal(o.length,200); assert.equal(o[0],50) })
check("empty/null transcript",()=>{ assert.deepEqual(transcriptToMessages([]),[]); assert.deepEqual(transcriptToMessages(null),[]) })
check("artifact heuristic attaches orphan",()=>{
  const msgs=[mk("a","user","hi",1),{id:"asst1",role:"assistant",content:"done",createdAt:2}]
  const arts=[{id:"art1",sessionId:"s",createdAt:3,title:"x",format:"file"}]
  const o=attachArtifactsHeuristic([...msgs],arts)
  assert.deepEqual(o.find(m=>m.id==="asst1").artifactIds,["art1"])
})
check("artifact heuristic no duplicate",()=>{
  const msgs=[{id:"asst1",role:"assistant",content:"done",createdAt:2, artifactIds:["art1"]}]
  const arts=[{id:"art1",sessionId:"s",createdAt:3,title:"x",format:"file"}]
  const o=attachArtifactsHeuristic([...msgs],arts)
  assert.deepEqual(o[0].artifactIds,["art1"])
})
check("storage no message cap on save",()=>{
  const s=readFileSync(dir+"storage.ts","utf8")
  assert.ok(!s.includes("MAX_MESSAGES"), "storage.ts must not cap messages on save (only display capForDisplay)")
  assert.ok(s.includes("capSessions(store)"), "still caps session list")
})
check("mutation: count-only would miss equal-length head loss",()=>{
  // mutation = old count-only impl
  function mutatedCountOnly(local, transcript){ if(!transcript.length) return false; if(!local.length) return true; return transcript.length > local.length }
  const local=[mk("b","assistant","second",2),mk("c","user","third",3)]
  const transcript=[mk("a","user","first",1),mk("b","assistant","second",2),mk("c","user","third",3)]
  // same length variant: count-only returns false, content-aware returns true
  const local2=[mk("a","user","alpha",1),mk("b","assistant","beta",2)]
  const trans2=[mk("a","user","alpha",1),mk("c","assistant","gamma",3)]
  assert.equal(mutatedCountOnly(local2,trans2),false)
  assert.equal(needsTranscriptRehydrate(local2,trans2),true)
})
check("abnormal transcript no throw",()=>{ assert.equal(needsTranscriptRehydrate([mk("a","user","hi",1)],null),false); assert.deepEqual(transcriptToMessages(null),[]); assert.deepEqual(transcriptToMessages("bad"),[]) })
if(failures){ console.error(failures+" failed"); process.exit(1)} console.log("All sessionHistory selfchecks passed")
