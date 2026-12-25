import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
const dir = fileURLToPath(new URL(".", import.meta.url))
const { needsTranscriptRehydrate, transcriptToMessages, capForDisplay, mergeForRehydrate, attachArtifactsHeuristic, uniqueArtifactIds, messageCardIds, isUserUploadArtifact } = await import("./sessionHistory.ts")
const { projectSessionView } = await import(new URL("../../../../../../packages/shared/src/sessionProjection.ts", import.meta.url).href)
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
check("artifact heuristic duplicate id in input lands once",()=>{
  // Same artifact id listed twice (double import / re-emitted tool result).
  const msgs=[{id:"asst1",role:"assistant",content:"done",createdAt:2}]
  const arts=[{id:"art1",sessionId:"s",createdAt:3,title:"x",format:"file"},{id:"art1",sessionId:"s",createdAt:4,title:"x",format:"file"}]
  const o=attachArtifactsHeuristic([...msgs],arts)
  assert.deepEqual(o[0].artifactIds,["art1"])
})
check("artifact heuristic two different artifacts on one message both stay",()=>{
  const msgs=[mk("u","user","hi",1),{id:"asst1",role:"assistant",content:"done",createdAt:2}]
  const arts=[{id:"art1",sessionId:"s",createdAt:3,title:"x",format:"file"},{id:"art2",sessionId:"s",createdAt:4,title:"y",format:"file"}]
  const o=attachArtifactsHeuristic([...msgs],arts)
  assert.deepEqual(o.find(m=>m.id==="asst1").artifactIds,["art1","art2"])
})
check("artifact heuristic idempotent on second pass",()=>{
  const msgs=[{id:"asst1",role:"assistant",content:"done",createdAt:2}]
  const arts=[{id:"art1",sessionId:"s",createdAt:3,title:"x",format:"file"},{id:"art2",sessionId:"s",createdAt:4,title:"y",format:"file"}]
  const once=attachArtifactsHeuristic([...msgs],arts)
  const twice=attachArtifactsHeuristic(once,arts)
  assert.deepEqual(twice.find(m=>m.id==="asst1").artifactIds,["art1","art2"])
})
check("uniqueArtifactIds keeps order, drops repeats and blanks",()=>{
  assert.deepEqual(uniqueArtifactIds(["b","a","b","c","a"]),["b","a","c"])
  assert.deepEqual(uniqueArtifactIds(["x",null,undefined,"","x","y"]),["x","y"])
  assert.deepEqual(uniqueArtifactIds([]),[])
  assert.deepEqual(uniqueArtifactIds(undefined),[])
})
check("both render sites render cards through messageCardIds (source guard)",()=>{
  const list=readFileSync(dir+"../chat/MessageList.tsx","utf8")
  const bubble=readFileSync(dir+"../chat/MessageBubble.tsx","utf8")
  assert.ok(list.includes("const cardIds = hoistedIds && hoistedIds.length > 0 ? uniqueArtifactIds([...hoistedIds, ...messageCardIds(m)]) : messageCardIds(m)"), "MessageList cards must go through messageCardIds")
  assert.ok(list.includes("const renderCardIds = m.role === 'assistant' ? cardIds.filter((aid) => !userAttachmentArtifactIds.has(aid)) : cardIds"), "MessageList must suppress user-attachment duplicate assistant cards")
  assert.ok(list.includes("renderCardIds.length > 0") && list.includes("renderCardIds.map("), "MessageList must render the deduped renderCardIds")
  assert.ok(!list.includes("m.artifactIds.map("), "MessageList must not map raw artifactIds (dup id = dup card)")
  // 2026-10-09 (qa-7): MessageBubble's user-attachment face now renders the
  // ordered per-attachment plan (Lane C spec 4+5: original order, never null,
  // count恒等) instead of the artifact-first card group — the artifact-first
  // grouping is what dropped cards / lost order. Guard THAT contract: the
  // dedupe-by-message alias still lives in MessageList, and the bubble must go
  // through buildAttachmentPlan + AttachmentPlanGroup.
  assert.ok(bubble.includes("buildAttachmentPlan(atts, sess?.artifacts)"), "MessageBubble must build the ordered attachment plan")
  assert.ok(
    (bubble.match(/<AttachmentPlanGroup plan=\{attachPlan\}/g)||[]).length === 3,
    "all three MessageBubble sites (attachments-only + edit + normal) must render the plan group",
  )
  assert.ok(!bubble.includes("atts.map((a) => a.artifactId)"), "MessageBubble must not map raw attachment artifactIds (dup id = dup card)")
  assert.ok(!bubble.includes("const linked = atts.filter((a) => !!a.artifactId)"), "MessageBubble must not keep the undeduped linked list")
})
check("card path: one card per artifact per message",()=>{
  // 1) the same artifact id twice in artifactIds (double import / re-emitted tool result).
  assert.deepEqual(messageCardIds({id:"a1",role:"assistant",createdAt:1,artifactIds:["art1","art1"]}),["art1"],"duplicate artifactIds render one card")
  assert.deepEqual(messageCardIds({id:"a1",role:"assistant",createdAt:1,artifactIds:["art2","art1","art2"]}),["art2","art1"],"first-occurrence order kept")
  // 2) the same artifact as an artifactIds entry AND an attachments[].artifactId,
  //    on the same row. The role decides which field is a card; the other is not.
  assert.deepEqual(messageCardIds({id:"u1",role:"user",createdAt:1,artifactIds:["art1"],attachments:[{id:"x",artifactId:"art1"},{id:"y",artifactId:"art1"}]}),["art1"],"user row: attachments dedupe to one card")
  assert.deepEqual(messageCardIds({id:"a2",role:"assistant",createdAt:1,artifactIds:["art1"],attachments:[{id:"x",artifactId:"art1"}]}),["art1"],"assistant row: artifactIds dedupe to one card")
  // plain attachments (no artifactId) are not cards, and non-chat rows never are
  assert.deepEqual(messageCardIds({id:"u2",role:"user",createdAt:1,attachments:[{id:"x"},{id:"y",artifactId:null}]}),[])
  assert.deepEqual(messageCardIds({id:"t1",role:"tool-call",createdAt:1,artifactIds:["art1"]}),[])
  assert.deepEqual(messageCardIds(),[])
})
check("card path: a live bind survives a reload and a re-bind",()=>{
  const bind=[{v:1,seq:1,ts:1,k:"msg",id:"m1",d:{role:"assistant",content:"done",createdAt:2}},{v:1,seq:2,ts:2,k:"msg",id:"m1",d:{artifactIds:["art1"]}},{v:1,seq:3,ts:3,k:"msg",id:"m1",d:{artifactIds:["art1","art2"]}}]
  const {messages}=projectSessionView({transcript:[],uiEvents:bind})
  const arts=[{id:"art1",sessionId:"s",createdAt:3,title:"x",format:"file"},{id:"art2",sessionId:"s",createdAt:4,title:"y",format:"file"}]
  const once=attachArtifactsHeuristic(messages.map(m=>({...m})),arts)
  const twice=attachArtifactsHeuristic(once,arts)
  const ids=messageCardIds(twice.find(m=>m.id==="m1"))
  assert.deepEqual(ids,["art1","art2"],"each bound artifact renders exactly once after reload + re-bind")
  // The pre-fix producer wrote single-id patches; the projection replaces per key,
  // so the earlier binding vanished. This is why the patch must re-emit the array.
  const old=projectSessionView({transcript:[],uiEvents:[bind[0],bind[1],{v:1,seq:3,ts:3,k:"msg",id:"m1",d:{artifactIds:["art2"]}}]}).messages.find(m=>m.id==="m1")
  assert.deepEqual(messageCardIds(old),["art2"],"single-id patch loses the earlier binding (mutation evidence)")
})
check("artifact/append disk mirror writes the merged array (source guard)",()=>{
  // ui-events folds later patches OVER earlier ones per key, so a single-id
  // patch silently drops the ids already on the message after a restart.
  const ctx=readFileSync(dir+"SessionContext.tsx","utf8")
  const start=ctx.indexOf("} else if (action.type === 'artifact/append' && action.artifact) {")
  assert.ok(start>0, "dispatch artifact/append mirror block must exist")
  const block=ctx.slice(start, start+900)
  assert.ok(block.includes("uniqueArtifactIds("), "mirror patch must re-emit the merged id array")
  assert.ok(!block.includes("artifactIds: [action.artifact.id]"), "mirror patch must not overwrite with a single id")
})
check("neighbouring dedupe sites: pending drain + reducer bind already dedupe",()=>{
  const ctx=readFileSync(dir+"SessionContext.tsx","utf8")
  // pendingArtifactBinds drains (hydrate/open + message/append) merge through a Set
  const drainStart=ctx.indexOf("function drainPendingToExistingAssistants")
  assert.ok(drainStart>0,"drainPendingToExistingAssistants must exist")
  assert.ok(ctx.slice(drainStart,drainStart+1400).includes("new Set("),"hydrate drain must dedupe ids")
  const maStart=ctx.indexOf("case 'message/append':")
  const maEnd=ctx.indexOf("case 'message/update':",maStart)
  assert.ok(ctx.slice(maStart,maEnd).includes("new Set("),"message/append drain must dedupe ids")
  // reducer add-to-message bind must stay guarded by includes()
  assert.ok(ctx.includes("mids.includes(a.id) ? m : { ...m, artifactIds: [...mids, a.id] }"),"reducer bind must skip ids already present")
  // mergeForRehydrate dedupes by id, capForDisplay is a pure slice (no dup source)
  const merged=mergeForRehydrate([mk("a","user","hi",1)],[mk("a","user","hi",1),mk("a","user","hi",1)])
  assert.equal(merged.filter(m=>m.id==="a").length,1,"mergeForRehydrate keeps one row per id")
  assert.deepEqual(capForDisplay([1,2,3],2),[2,3],"capForDisplay slice keeps no dup semantics")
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
check("isUserUploadArtifact detects uploads/ sourcePath and path fields",()=>{
  assert.equal(isUserUploadArtifact({ sourcePath: 'uploads/voice-1.silk' }), true)
  assert.equal(isUserUploadArtifact({ sourcePath: 'uploads\\photo.jpg' }), true)
  assert.equal(isUserUploadArtifact({ content: { path: 'sessions/s/uploads/photo.jpg' } }), true)
  assert.equal(isUserUploadArtifact({ content: { relPath: 'uploads/doc.pdf' } }), true)
  assert.equal(isUserUploadArtifact({ path: 'sessions/s/uploads/video.mp4' }), true)
  assert.equal(isUserUploadArtifact({ sourcePath: 'report.docx' }), false)
  assert.equal(isUserUploadArtifact({ content: { path: 'deck/index.html' } }), false)
  assert.equal(isUserUploadArtifact(null), false)
})
check("artifact heuristic never attaches a user-referenced attachment artifact to assistant",()=>{
  const msgs=[
    {id:"u1",role:"user",content:"see file",createdAt:1,attachments:[{id:"att",name:"photo.jpg",relPath:"uploads/photo.jpg",size:10,artifactId:"art_u"}]},
    {id:"asst1",role:"assistant",content:"done",createdAt:2},
  ]
  const arts=[{id:"art_u",sessionId:"s",createdAt:3,title:"photo.jpg",format:"file",sourcePath:"uploads/photo.jpg"}]
  const o=attachArtifactsHeuristic([...msgs],arts)
  assert.equal(o.find(m=>m.id==="asst1").artifactIds, undefined, "user upload must not attach to the assistant")
})
check("artifact heuristic never attaches uploads/ artifacts even without a user attachment link",()=>{
  const msgs=[mk("u1","user","voice",1),{id:"asst1",role:"assistant",content:"done",createdAt:2}]
  const arts=[
    {id:"art_silk",sessionId:"s",createdAt:3,title:"voice-1.silk",format:"file",sourcePath:"uploads/voice-1.silk"},
    {id:"art_photo",sessionId:"s",createdAt:4,title:"photo.jpg",format:"file",content:{path:"sessions/s/uploads/photo.jpg"}},
  ]
  const o=attachArtifactsHeuristic([...msgs],arts)
  assert.equal(o.find(m=>m.id==="asst1").artifactIds, undefined, "uploads artifacts must never land on an assistant row")
})
check("artifact heuristic still attaches non-upload assistant orphans to nearest preceding assistant",()=>{
  const msgs=[mk("u1","user","make doc",1),{id:"asst1",role:"assistant",content:"done",createdAt:2}]
  const arts=[{id:"art_doc",sessionId:"s",createdAt:3,title:"report.docx",format:"file",sourcePath:"report.docx"}]
  const o=attachArtifactsHeuristic([...msgs],arts)
  assert.deepEqual(o.find(m=>m.id==="asst1").artifactIds, ["art_doc"])
})
if(failures){ console.error(failures+" failed"); process.exit(1)} console.log("All sessionHistory selfchecks passed")
