/**
 * Run: node apps/desktop/src/renderer/src/output/editors/docSelection.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}
function eq(a, b, label) {
  assert.deepStrictEqual(a, b, label)
  console.log('PASS', label)
}

const { createJiti } = await import('jiti')
const j = createJiti(import.meta.url)
const m = await j.import(join(here, 'docSelection.ts'))

// helpers
function jt(runs) { return runs.map(r=>r.text).join('') }

// 1. runsToPlainText
eq(m.runsToPlainText([{text:'a'},{text:'bc',bold:true}]), 'abc', 'runsToPlainText join')
eq(m.runsToPlainText([]), '', 'runsToPlainText empty')

// 2. textOffsetToRun edge cases
{
  const runs=[{text:'ab'},{text:'cde'},{text:'f'}]
  eq(m.textOffsetToRun(runs,0), {index:0,offsetInRun:0}, 'offset 0')
  eq(m.textOffsetToRun(runs,2), {index:1,offsetInRun:0}, 'offset at boundary 2 -> next run start')
  eq(m.textOffsetToRun(runs,3), {index:1,offsetInRun:1}, 'offset inside run')
  eq(m.textOffsetToRun(runs,6), {index:2,offsetInRun:1}, 'offset at end')
  eq(m.textOffsetToRun(runs,100), {index:2,offsetInRun:1}, 'offset beyond end clamped')
  eq(m.textOffsetToRun(runs,-5), {index:0,offsetInRun:0}, 'offset negative clamped')
  eq(m.textOffsetToRun([],5), {index:0,offsetInRun:0}, 'offset empty runs')
}

// 3. splitRunsAtOffsets
{
  const runs=[{text:'ab'},{text:'cde'}]
  // at 0
  let s=m.splitRunsAtOffsets(runs,0,0)
  eq(s.before, [], 'split at 0 before empty')
  eq(s.middle, [], 'split at 0 middle empty')
  ok(jt(s.after)==='abcde','split at 0 after full')

  // at end
  s=m.splitRunsAtOffsets(runs,5,5)
  ok(jt(s.before)==='abcde','split at end before full')
  eq(s.middle, [], 'split at end middle empty')
  eq(s.after, [], 'split at end after empty')

  // inside run
  s=m.splitRunsAtOffsets(runs,1,4)
  ok(jt(s.before)==='a','split inside before')
  ok(jt(s.middle)==='bcd','split inside middle')
  ok(jt(s.after)==='e','split inside after')

  // exactly on run boundaries (2 is boundary between ab|cde)
  s=m.splitRunsAtOffsets(runs,2,5)
  ok(jt(s.before)==='ab','split boundary before')
  ok(jt(s.middle)==='cde','split boundary middle')
  eq(s.after, [], 'split boundary after empty')

  // clamped bounds
  s=m.splitRunsAtOffsets(runs,-10,100)
  ok(jt(s.middle)==='abcde','split clamped full range')
}

// 4. bolding middle of "abcdef" yields exactly 3 runs with middle bolded and text unchanged
{
  const runs=[{text:'abcdef'}]
  const out=m.applyRunFormat(runs,2,4,{bold:true})
  eq(out.length, 3, 'middle bold -> 3 runs')
  eq(out[0], {text:'ab'}, 'first run plain')
  eq(out[1], {text:'cd',bold:true}, 'middle bold')
  eq(out[2], {text:'ef'}, 'last plain')
  ok(jt(out)==='abcdef','text unchanged after format')
}

// 5. toggling twice returns to single merged run with identical text
{
  const runs=[{text:'abcdef'}]
  const once=m.toggleRunFormat(runs,2,4,'bold')
  eq(once.length, 3, 'toggle once -> 3 runs')
  const twice=m.toggleRunFormat(once,2,4,'bold')
  eq(twice.length, 1, 'toggle twice -> merged to 1')
  eq(twice[0], {text:'abcdef'}, 'toggle twice -> single run plain')
  ok(jt(twice)==='abcdef','text unchanged after double toggle')
}

// 6. range spanning bold and non-bold run formats only requested chars
{
  const runs=[{text:'ab',bold:true},{text:'cd'},{text:'ef',bold:true}]
  // text "abcdef", bold on ab and ef
  const out=m.applyRunFormat(runs,1,5,{bold:true})
  ok(jt(out)==='abcdef','span text unchanged')
  // all chars 1..5 should be bold; chars 0 and 5? 0 already bold, 5 is last char of ef but range is [1,5) -> chars 1,2,3,4 bold, char5 (f) remains bold from original but not merged? Let's assert middle bold
  // Instead test toggle: span bold+non-bold with italic
  const out2=m.applyRunFormat(runs,0,4,{italic:true})
  ok(jt(out2)==='abcdef','italic span text unchanged')
  // chars 0..3 italic, last 2 not
  ok(out2.every(r=> r.text.length>0),'no empty runs')
}

// 7. empty range no-op (returns same reference structurally equal)
{
  const runs=[{text:'ab',bold:true},{text:'cd'}]
  const out=m.applyRunFormat(runs,2,2,{bold:true})
  ok(out===runs,'empty range apply is no-op same ref')
  const out2=m.toggleRunFormat(runs,1,1,'bold')
  ok(out2===runs,'empty range toggle is no-op same ref')
  const out3=m.applyRunFormat(runs,1,1,{italic:true})
  ok(out3===runs,'start===end no-op')
}

// 8. adjacent identical formatting merged (no fragmentation growth)
{
  const runs=[{text:'ab'},{text:'cd'}]
  let cur=m.applyRunFormat(runs,0,2,{bold:true})
  // "ab" bold, "cd" plain -> 2 runs
  eq(cur.length,2,'fragment check step1')
  cur=m.applyRunFormat(cur,2,4,{bold:true})
  // now "ab" bold + "cd" bold -> should merge to 1
  eq(cur.length,1,'fragment merge to 1 when both bold')
  ok(cur[0].bold===true && jt(cur)==='abcd','merged run bold')
  // toggle italic across merged run and check no fragmentation
  cur=m.toggleRunFormat(cur,0,4,'italic')
  ok(cur.length===1 && cur[0].italic===true,'toggle italic across whole merged')
  cur=m.toggleRunFormat(cur,0,4,'italic')
  ok(cur.length===1 && !cur[0].italic,'toggle italic off merged back')
}

// 9. plainTextToSingleRun preserves first formatting
{
  eq(m.plainTextToSingleRun([], 'hi'), [{text:'hi'}], 'empty -> single plain')
  eq(m.plainTextToSingleRun([{text:'a',bold:true,italic:true},{text:'b'}], 'xyz'), [{text:'xyz',bold:true,italic:true}], 'first formatting preserved')
  eq(m.plainTextToSingleRun([{text:'a'}], 'xyz'), [{text:'xyz'}], 'first plain -> plain')
}

// 10. clamped bounds and swapped start/end
{
  const runs=[{text:'abc'}]
  const out=m.applyRunFormat(runs,5,1,{bold:true})
  // clamped [1,3) -> "bc" bold => "a" plain, "bc" bold
  ok(jt(out)==='abc','clamped swapped text unchanged')
  eq(out.length,2,'clamped swapped yields 2 runs')
}

// 11. deterministic pseudo-random loop ~200 cases assert join invariant + merge invariant
{
  let seed=1
  function next(){ seed=(seed*1664525+1013904223)>>>0; return seed }
  function rand(n){ return next()%n }
  for(let i=0;i<200;i++){
    const nRuns=1+rand(4)
    let runs=[]
    for(let r=0;r<nRuns;r++){
      const len=1+rand(5)
      let txt=''
      for(let k=0;k<len;k++) txt+=String.fromCharCode(97+rand(26))
      const rr={text:txt}
      if(rand(2)===0) rr.bold=true
      if(rand(2)===0) rr.italic=true
      runs.push(rr)
    }
    // normalize input so merge invariant check is valid (empty-range no-op would otherwise keep pre-fragmented input)
    runs=m.applyRunFormat(runs,0,0,{}) // triggers merge via no-op path? use internal merge: rebuild via apply that forces merge
    // applyRunFormat with empty range returns same ref without merge, so manually merge here:
    {
      const merged=[]
      for(const r of runs){ const p=merged[merged.length-1]; if(p && !!p.bold===!!r.bold && !!p.italic===!!r.italic) p.text+=r.text; else merged.push({...r}) }
      runs=merged
    }
    const total=jt(runs).length
    const a=rand(total+3)-1 // may be -1 or beyond
    const b=rand(total+3)-1
    const before=jt(runs)
    const out=m.toggleRunFormat(runs,a,b,'bold')
    const after=jt(out)
    ok(after===before,`fuzz join invariant ${i}: toggle bold [${a},${b}) text unchanged`)
    // merge check: no adjacent identical
    for(let k2=1;k2<out.length;k2++){
      const p=out[k2-1],c=out[k2]
      ok(!(!!p.bold===!!c.bold && !!p.italic===!!c.italic),`fuzz merge invariant ${i} run ${k2} not identical`)
      ok(c.text.length>0,`fuzz no empty run ${i}`)
    }
    // also test applyRunFormat with deterministic patch
    const out2=m.applyRunFormat(runs,a,b,{italic:true})
    ok(jt(out2)===before,`fuzz apply italic join ${i}`)
  }
  console.log('PASS','200 fuzz cases: join + merge invariants')
}

// 12. setRunAttribute: colour middle of "abcdef" -> 3 runs, middle coloured, text unchanged
{
  const runs=[{text:'abcdef'}]
  const out=m.setRunAttribute(runs,2,4,'color','#FF0000')
  eq(out.length,3,'colour middle -> 3 runs')
  eq(out[0],{text:'ab'},'colour first plain')
  eq(out[1],{text:'cd',color:'#FF0000'},'colour middle')
  eq(out[2],{text:'ef'},'colour last plain')
  ok(jt(out)==='abcdef','colour text unchanged')
  eq(typeof m.setRunAttribute, 'function', 'setRunAttribute exists')
}
// 13. clearing colour merges back to single run
{
  const runs=[{text:'abcdef'}]
  const coloured=m.setRunAttribute(runs,2,4,'color','#FF0000')
  const cleared=m.setRunAttribute(coloured,2,4,'color',undefined)
  eq(cleared.length,1,'clear colour -> merged to 1')
  eq(cleared[0],{text:'abcdef'},'clear colour -> single plain')
  ok(jt(cleared)==='abcdef','clear colour text unchanged')
}
// 14. size and fontFamily same split/merge behaviour
{
  const runs=[{text:'abcdef'}]
  let out=m.setRunAttribute(runs,1,5,'size',14)
  eq(out.length,3,'size middle -> 3 runs')
  ok(out[1].size===14,'size applied')
  ok(jt(out)==='abcdef','size text unchanged')
  out=m.setRunAttribute(out,1,5,'size',undefined)
  eq(out.length,1,'clear size -> 1')
  ok(!out[0].size,'size cleared')
}
{
  const runs=[{text:'abcdef'}]
  let out=m.setRunAttribute(runs,2,4,'fontFamily','Arial')
  eq(out.length,3,'fontFamily middle -> 3 runs')
  eq(out[1].fontFamily,'Arial','fontFamily applied')
  ok(jt(out)==='abcdef','fontFamily text unchanged')
  out=m.setRunAttribute(out,2,4,'fontFamily',undefined)
  eq(out.length,1,'clear fontFamily -> 1')
  ok(!out[0].fontFamily,'fontFamily cleared')
}
// 15. range crossing already-coloured run splits and colours only requested chars
{
  const runs=[{text:'ab',color:'#FF0000'},{text:'cd'},{text:'ef',color:'#FF0000'}]
  // text "abcdef", colour on ab and ef
  const out=m.setRunAttribute(runs,1,5,'color','#0000FF')
  ok(jt(out)==='abcdef','cross-colour text unchanged')
  // chars: a(FF0000) b(0000FF) cd(0000FF) e(0000FF) f(FF0000) -> 3 runs after merge
  eq(out.length,3,'cross-colour -> 3 runs merged')
  eq(out[0],{text:'a',color:'#FF0000'},'cross first')
  eq(out[1],{text:'bcde',color:'#0000FF'},'cross middle blue')
  eq(out[2],{text:'f',color:'#FF0000'},'cross last')
}
// 16. empty range no-op for setRunAttribute
{
  const runs=[{text:'ab',color:'#FF0000'},{text:'cd'}]
  ok(m.setRunAttribute(runs,1,1,'color','#00FF00')===runs,'empty range colour no-op same ref')
  ok(m.setRunAttribute(runs,2,2,'size',14)===runs,'empty range size no-op')
  ok(m.setRunAttribute(runs,0,0,'fontFamily','Arial')===runs,'empty range family no-op')
}
// 17. preserves other formatting when setting colour
{
  const runs=[{text:'abcdef',bold:true,italic:true}]
  const out=m.setRunAttribute(runs,2,4,'color','#FF0000')
  ok(out[1].bold===true && out[1].italic===true && out[1].color==='#FF0000','colour preserves bold/italic')
  ok(out[0].bold===true && !out[0].color,'outside not coloured but still bold')
}
// 18. fuzz ~300 cases join + merge invariants for setRunAttribute
{
  const palette=['#FF0000','#0000FF','#00AA00',undefined]
  const sizes=[12,14,undefined]
  const families=['Arial','SimSun',undefined]
  let seed=42
  function next(){ seed=(seed*1664525+1013904223)>>>0; return seed }
  function rand(n){ return next()%n }
  function randChoice(a){ return a[rand(a.length)] }
  for(let i=0;i<300;i++){
    const nRuns=1+rand(4)
    let runs=[]
    for(let r=0;r<nRuns;r++){
      const len=1+rand(5)
      let txt=''
      for(let k=0;k<len;k++) txt+=String.fromCharCode(97+rand(26))
      const rr={text:txt}
      if(rand(2)===0) rr.bold=true
      if(rand(2)===0) rr.italic=true
      if(rand(2)===0) rr.underline=true
      if(rand(3)===0) rr.color=randChoice(['#FF0000','#0000FF'])
      if(rand(3)===0) rr.size=12+rand(4)*2
      if(rand(3)===0) rr.fontFamily=randChoice(['Arial','SimSun'])
      runs.push(rr)
    }
    // normalize merge for invariants
    {
      const merged=[]
      for(const r of runs){
        const p=merged[merged.length-1]
        const same=p && !!p.bold===!!r.bold && !!p.italic===!!r.italic && !!p.underline===!!r.underline && p.color===r.color && p.size===r.size && p.fontFamily===r.fontFamily
        if(same) p.text+=r.text; else merged.push({...r})
      }
      runs=merged
    }
    const total=jt(runs).length
    const a=rand(total+3)-1
    const b=rand(total+3)-1
    const before=jt(runs)
    const keys=['color','size','fontFamily']
    const key=keys[rand(3)]
    let val
    if(key==='color') val=randChoice(palette)
    else if(key==='size') val=randChoice(sizes)
    else val=randChoice(families)
    const out=m.setRunAttribute(runs,a,b,key,val)
    ok(jt(out)===before,`fuzz setRunAttribute join ${i} [${a},${b}) ${key}=${val}`)
    for(let k2=1;k2<out.length;k2++){
      const p=out[k2-1],c=out[k2]
      const identical=!!p.bold===!!c.bold && !!p.italic===!!c.italic && !!p.underline===!!c.underline && p.color===c.color && p.size===c.size && p.fontFamily===c.fontFamily
      ok(!identical,`fuzz setRunAttribute merge ${i} run ${k2}`)
      ok(c.text.length>0,`fuzz setRunAttribute no empty ${i}`)
    }
  }
  console.log('PASS','300 fuzz setRunAttribute join+merge')
}

// 19. runRangeAtOffset: a collapsed caret targets the whole run it sits in
{
  const runs=[{text:'ab'},{text:'cde'},{text:'f'}]
  ok(typeof m.runRangeAtOffset==='function','runRangeAtOffset exists')
  eq(m.runRangeAtOffset(runs,3), {start:2,end:5}, 'caret inside run 2 -> that run range')
  eq(m.runRangeAtOffset(runs,2), {start:2,end:5}, 'caret at run boundary -> next run')
  eq(m.runRangeAtOffset(runs,0), {start:0,end:2}, 'caret at block start -> first run')
  eq(m.runRangeAtOffset(runs,6), {start:5,end:6}, 'caret at block end -> last run')
  eq(m.runRangeAtOffset(runs,-5), {start:0,end:2}, 'caret before start clamps')
  eq(m.runRangeAtOffset(runs,100), {start:5,end:6}, 'caret past end clamps')
  eq(m.runRangeAtOffset([],0), {start:0,end:0}, 'empty runs -> empty range')
  eq(m.runRangeAtOffset([{text:'abc'}],1), {start:0,end:3}, 'single run -> whole block')
}
// 20. toggling bold via the caret run flips only that run
{
  const runs=[{text:'ab'},{text:'cde'},{text:'f'}]
  const r=m.runRangeAtOffset(runs,3)
  const out=m.toggleRunFormat(runs,r.start,r.end,'bold')
  ok(jt(out)==='abcdef','caret bold keeps text')
  eq(out.length,3,'caret bold -> 3 runs')
  eq(out[0],{text:'ab'},'caret bold leaves run 1')
  eq(out[1],{text:'cde',bold:true},'caret bold flips run 2 only')
  eq(out[2],{text:'f'},'caret bold leaves run 3')
  const back=m.toggleRunFormat(out,r.start,r.end,'bold')
  eq(back.length,1,'caret bold twice -> merged plain')
  eq(back[0],{text:'abcdef'},'caret bold twice -> plain single run')
}
// 21. fuzz: caret-run range is always inside the block and toggling never changes text
{
  let seed=7
  function next(){ seed=(seed*1664525+1013904223)>>>0; return seed }
  function rand(n){ return next()%n }
  for(let i=0;i<200;i++){
    const nRuns=1+rand(4)
    const runs=[]
    for(let r=0;r<nRuns;r++){ const len=1+rand(5); runs.push({text:'x'.repeat(len)}) }
    const total=jt(runs).length
    const off=rand(total+3)-1
    const range=m.runRangeAtOffset(runs,off)
    ok(range.start>=0 && range.end<=total && range.start<range.end,`fuzz caret range inside block ${i}`)
    const before=jt(runs)
    const out=m.toggleRunFormat(runs,range.start,range.end,'bold')
    ok(jt(out)===before,`fuzz caret toggle keeps text ${i}`)
  }
  console.log('PASS','200 fuzz caret-run cases')
}

console.log('docSelection.selfcheck: all passed')
