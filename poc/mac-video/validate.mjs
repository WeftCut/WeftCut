import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const file=process.argv[2]
const log=readFileSync(process.argv[3],'utf8').trim().split('\n').map(JSON.parse)
assert.equal(log.length,12)
const pixels=1920*1080
const bytes=execFileSync(process.env.FFMPEG||'ffmpeg',['-nostdin','-loglevel','error','-c:v','h264','-i',file,'-frames:v','12','-f','rawvideo','-pix_fmt','yuv420p','-'],{maxBuffer:64*1024*1024})
assert.equal(bytes.length,pixels*3/2*log.length)
const norm=v=>Math.round(Math.max(0,Math.min(1,v))*255)
const results=log.map(({i,drawMs,releaseMs,seen},index)=>{
 assert.equal(i,index)
 assert.equal(seen.index,i)
 const base=i*pixels*3/2
 let n=0,max=0,sum=0
 for(let y=26;y<1080;y+=61)for(let x=47;x<1920;x+=103){
   const uv=base+pixels+Math.floor(y/2)*960+Math.floor(x/2)
   const Y=(bytes[base+1920*y+x]-16)/219
   const U=(bytes[uv]-128)/224,V=(bytes[uv+pixels/4]-128)/224
   for(const v of [norm(Y+1.5748*V),norm(Y-.18732427*U-.46812427*V),norm(Y+1.8556*U),255]){
      const error=Math.abs(v-seen.samples[n++])
      max=Math.max(max,error);sum+=error
   }
 }
 assert.equal(n,seen.samples.length)
 return {i,drawMs,releaseMs,timestamp:seen.timestamp,format:seen.format,pixels:n/4,max,mean:sum/n}
})
console.log(JSON.stringify(results,null,2))
for(const row of results){
 assert.equal(row.timestamp,Math.round(row.i*1e6/30))
 assert.ok(row.max<=1,'RGBA8 rounding allowance exceeded')
}
