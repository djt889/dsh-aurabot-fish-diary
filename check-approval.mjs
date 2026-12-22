import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFish } from './lib/fish.mjs'
import { test } from 'node:test'
const link='https://www.bilibili.com/video/BV1234567890'
const msg=(user,id,patch={})=>({platform:'qq',bot:'q',kind:'private',chat:user,user,id,...patch})
const grp=(user,id,chat='g')=>msg(user,id,{kind:'group',chat})
function setup({publish}={}){
 const file=join(mkdtempSync(join(tmpdir(),'fish-approval-')),'state.json'),posts=[],pubs=[]
 const cfg={accounts:{bili:'a',douyin:'d'},owners:[['qq','q','o']],groups:[['qq','q','g']],write:true,auto:true,topics:['猫'],share:true,coins:1}
 const platform={inspect:async id=>({id,author:'author1',frames:['visual'],public:true}),search:async()=>['BV1234567890'],post:async x=>{posts.push(x);return {confirmed:true,id:'receipt'}}}
 const deps={file,cfg,platforms:{bili:platform,douyin:platform},understand:async v=>v.frames[0]+'猫',publish:publish??(async x=>{pubs.push(x);return {ok:true,receipts:[{ids:['qq1']}]}})}
 return {fish:createFish(deps),deps,cfg,platform,posts,pubs}
}
test('explore 分享条件不满足：publish 返回 undefined 时未发出，保持 recorded',async()=>{
 const {fish,deps}=setup({publish:async()=>undefined})
 const row=await fish.explore('bili')
 assert.equal(row.status,'recorded');assert.equal(fish.diary()[0].status,'recorded');assert.equal(createFish(deps).diary()[0].status,'recorded')
})
test('explore 未开启分享：不调用发布，见闻保持 recorded',async()=>{
 const {fish,cfg,pubs}=setup();cfg.share=false
 const row=await fish.explore('bili')
 assert.equal(row.status,'recorded');assert.equal(pubs.length,0)
})
test('explore 发布抛错：保留 unconfirmed，重启不自动重试',async()=>{
 let n=0
 const {fish,deps}=setup({publish:async()=>{n++;throw Error('timeout')}})
 const row=await fish.explore('bili');assert.equal(row.status,'unconfirmed')
 const f=createFish(deps);assert.equal(await f.explore('bili'),undefined);assert.equal(n,1);assert.equal(f.diary()[0].status,'unconfirmed')
})
test('explore 已调用发布但无有效回执：保留 unconfirmed，不自动重试',async()=>{
 let n=0
 const {fish,deps}=setup({publish:async()=>{n++;return {ok:false,receipts:[]}}})
 const row=await fish.explore('bili');assert.equal(row.status,'unconfirmed')
 const f=createFish(deps);assert.equal(await f.explore('bili'),undefined);assert.equal(n,1);assert.equal(f.diary()[0].status,'unconfirmed')
})
test('explore 发布成功：记 sent 并保存回执',async()=>{
 const {fish,pubs}=setup()
 const row=await fish.explore('bili');assert.equal(row.status,'sent');assert.equal(row.receipts[0].ids[0],'qq1');assert.equal(pubs.length,1)
})
test('并发批准两条同内容申请：只发布一次，另一条失败',async()=>{
 const {fish,posts}=setup(),o=msg('o','o')
 const a=fish.request(grp('x','1'),'comment',link,'同一句').key,b=fish.request(grp('y','2'),'comment',link,'同一句').key
 const rs=await Promise.allSettled([fish.approve(o,a),fish.approve(o,b)])
 assert.equal(rs.filter(x=>x.status==='fulfilled').length,1);assert.equal(posts.length,1)
 assert.equal([fish.status(o,a).state,fish.status(o,b).state].filter(x=>x==='done').length,1)
})
test('等待详情期间到期：不得发布，过期任务不可再拒绝',async t=>{
 const {fish,platform,posts}=setup();let now=Date.now();t.mock.method(Date,'now',()=>now)
 const o=msg('o','o'),k=fish.request(grp('x','1'),'comment',link,'评论').key
 platform.inspect=async id=>{now+=600001;return {id,author:'a',frames:['visual'],public:true}}
 await assert.rejects(()=>fish.approve(o,k));assert.equal(posts.length,0)
 assert.throws(()=>fish.reject(o,k));assert.equal(fish.status(o,k).state,'expired')
})
test('等待详情期间被拒绝或关闭发布：不得发送',async()=>{
 const s=setup(),o=msg('o','o')
 const k=s.fish.request(grp('x','1'),'comment',link,'评论').key
 s.platform.inspect=async id=>{s.fish.reject(o,k);return {id}}
 await assert.rejects(()=>s.fish.approve(o,k));assert.equal(s.posts.length,0);assert.equal(s.fish.status(o,k).state,'rejected')
 const k2=s.fish.request(grp('x','2'),'comment',link,'另一句').key
 s.platform.inspect=async id=>{s.cfg.write=false;return {id}}
 await assert.rejects(()=>s.fish.approve(o,k2));assert.equal(s.posts.length,0);assert.equal(s.fish.status(o,k2).state,'pending')
})
test('平台称已确认但缺回执编号：记 unknown，不自动重试',async()=>{
 const {fish,platform}=setup(),o=msg('o','o'),seen=[]
 platform.post=async x=>{seen.push(x);return {confirmed:true}}
 const k=fish.request(grp('x','1'),'comment',link,'评论').key
 const r=await fish.approve(o,k);assert.equal(r.state,'unknown');assert.equal(r.receipt,undefined)
 await assert.rejects(()=>fish.approve(o,k));assert.equal(seen.length,1)
})
test('平台发布进行中：拒绝与重复批准均失效，完成后回执可用',async()=>{
 const {fish,platform}=setup(),o=msg('o','o'),seen=[]
 const k=fish.request(grp('x','1'),'comment',link,'评论').key
 platform.post=async x=>{seen.push(x);assert.throws(()=>fish.reject(o,k));await assert.rejects(()=>fish.approve(o,k));return {confirmed:true,id:'receipt'}}
 const r=await fish.approve(o,k);assert.equal(r.state,'done');assert.equal(r.receipt,'receipt');assert.equal(seen.length,1)
})
