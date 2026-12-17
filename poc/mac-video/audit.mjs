import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
const dir=process.argv[2]??fileURLToPath(new URL('.',import.meta.url))
const read=name=>readFileSync(join(dir,name),'utf8')
const rows=name=>read(name+'.jsonl').trim().split('\n').map(JSON.parse)
const median=xs=>xs.toSorted((a,b)=>a-b)[Math.floor(xs.length/2)]
const vt=rows('vt')
const normal=vt.filter(s=>s.mode!=='raw-seek')
assert.ok(normal.length>0)
for(const row of normal){
 assert.ok(row.hardware&&!row.error)
 assert.equal(row.frames,row.submitted)
 assert.equal(row.frames,row.ioSurfaces)
 assert.equal(row.errors+row.drops+row.wrongPTS+row.wrongCodes,0)
 if(row.seek>=0)assert.ok(row.targetFound)
}
console.log('VT pictures',normal.reduce((n,r)=>n+r.frames,0))
const bench=rows('comparison')
for(const s of bench){
 assert.equal(s.liveAfterDrain,0)
 if(s.mode==='surface'){
   assert.equal(s.cpuUploadBytesPerFrame,0)
   assert.ok(s.peakLeases>0)
 }
 if(s.verify)assert.ok(s.maxCodeError!==null && s.maxCodeError<=1)
}
const table=[]
for(const h of [1080,2160])for(const mode of ['cpu','upload','surface']){
 const measured=bench.filter(s=>!s.verify&&s.height===h&&s.mode===mode)
 assert.ok(bench.some(s=>s.verify&&s.height===h&&s.mode===mode&&s.outputSignatures>1))
 assert.ok(measured.length)
 table.push({h,mode,...Object.fromEntries(['decodeMs','ingestMs','drawAndWaitMs','meanMs','p95Ms'].map(k=>[k,+median(measured.map(s=>s[k])).toFixed(3)]))})
}
console.table(table)
for(const name of ['canvas-check','gpu-check']){
 const checks=JSON.parse(read(name+'.json'))
 assert.ok(checks.length)
 for(const [i,row] of checks.entries()){
  assert.equal(row.i,i)
  assert.equal(row.timestamp,Math.round(i*1e6/30))
  assert.ok(row.max<=1&&row.pixels>0)
 }
}
const times=[]
for(const i of [1,2,3]){
 const frames=rows('gpu-'+i)
 assert.ok(frames.length>6)
 frames.forEach((r,i)=>{
    assert.equal(r.i,i)
    assert.equal(r.seen.index,i)
    assert.equal(r.seen.timestamp,Math.round(i*1e6/30))
    assert.equal(r.seen.format,'RGBA')
    assert.ok(!r.seen.samples&&!r.seen.error&&r.releaseMs>=r.drawMs)
 })
 const a=frames.slice(6).map(s=>s.releaseMs).sort((a,b)=>a-b)
 times.push({i,count:frames.length,first:frames[0].releaseMs,avg:a.reduce((s,n)=>s+n,0)/a.length,p95:a[Math.ceil(.95*a.length)-1]})
}
console.table(times)
