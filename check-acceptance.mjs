import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFish } from './lib/fish.mjs'
import { install } from './lib/entry.mjs'
import { adapters } from './lib/platforms.mjs'
import { test } from 'node:test'

const link='https://www.bilibili.com/video/BV1234567890?share=foo'
const video='https://www.bilibili.com/video/BV1234567890'
const dy='https://www.douyin.com/video/123456789'
const dy2='https://www.douyin.com/video/222222'
const FIXED=new Date('2026-12-19T03:00:00Z').getTime()
const searchURL=topic=>'https://www.douyin.com/search/'+encodeURIComponent(topic)+'?type=video'

function makeHost(over={}){
  const dir=over.dir??mkdtempSync(join(tmpdir(),'fish-accept-'))
  const out=[],posts=[],biliSends=[],inspects=[],warns=[],asks=[],factory=[]
  const config={platform:'qq',instance:'bot',owner:'123',self:'555',bili:'99',biliOwner:'42',douyin:true,groups:['66'],write:true,reply:true,requests:3,daily:20,auto:false,share:false,topics:[],...(over.config??{})}
  const ctx={config,dataDir:()=>dir,
    tool(fn){factory.push(fn)},
    defineTool(s){return {...s,name:s.name.startsWith('aura-tool-')?s.name:'aura-tool-'+s.name,parameters:{type:'object',properties:s.properties??{},required:s.required??[]},async execute(args){try{return await s.execute(args??{})}catch(e){return {ok:false,message:String(e?.message??e)}}}}},
    middleware(fn){ctx.mid=fn},setInterval(fn){ctx.tick=fn},logger:{warn(x){warns.push(x)}},
    ask:async options=>{asks.push(options);return '回复'},
    bilibili:{
      accounts:()=>['99'],
      account:uid=>({
        internal:async(op,arg)=>{
          inspects.push({uid,op,arg})
          if(over.internal)return over.internal(op,arg)
          return {bvid:arg.bvid,owner:{mid:'author1'},title:'视频标题'}
        },
        comments:{create:async x=>{
          posts.push(x)
          if(over.comment)return over.comment(x)
          return {rpid:'12345'}
        }}
      })
    }
  }
  const fish=install(ctx,config,x=>x)
  const where=(user='123',priv=true,id='1',authority=priv?5:1,patch={})=>{
    const base={platform:'qq',bot:{id:'bot',selfId:'555'},isDirect:priv,target:priv?{type:'private',id:user,platform:'qq',botId:'bot'}:{type:'group',id:'66',platform:'qq',botId:'bot'},userId:user,messageId:id,authority,channelId:priv?'':'group:66'}
    const raw={...base,...patch}
    const session={...raw,type:raw.target.type}
    return {session,target:session.target,chat:{kind:session.type,chatId:session.type+':'+session.target.id,userId:session.userId},sessionId:'s',images:[],actors:()=>[session.userId]}
  }
  const mounted=w=>{const list=[];for(const f of factory){for(const t of [].concat(f(w)||[]))list.push(t)}return list}
  const call=async(name,args,user='123',priv=true,id='1',authority=priv?5:1,patch={})=>{const t=mounted(where(user,priv,id,authority,patch)).find(x=>x.name==='aura-tool-'+name);if(!t)return {ok:false,message:'工具未挂载'};return t.execute(args??{})}
  const run=async(name,args,user='123',priv=true,id='1',authority=priv?5:1,patch={})=>(await call(name,args,user,priv,id,authority,patch)).message
  const bili=async(msgId,ids=['1'],content='你好')=>{
    await ctx.mid({platform:'bilibili',bot:{selfId:'99'},isDirect:true,target:{type:'private',id:'42'},authority:1,userId:'42',messageId:msgId,content,send:async text=>{biliSends.push({msgId,text,ids});return ids}},()=>{})
  }
  const db=()=>JSON.parse(readFileSync(join(dir,'fish.json'),'utf8'))
  return {dir,ctx,config,fish,run,call,where,mounted,bili,db,out,posts,biliSends,inspects,warns,asks}
}
function searchHost(opt={}){
  const h=makeHost({config:opt.config})
  const s={pages:0,evals:0,gotos:[],site:null,current:null}
  if(!opt.noService)h.ctx.platformAccounts={
    status:()=>({state:opt.state??'public'}),
    async withPage(site,fn,signal,onBlocked){
      s.pages++;s.site=site
      if(opt.blocked)onBlocked?.(opt.blocked)
      const page={async goto(u){s.gotos.push(u);s.current=opt.redirect??u},async waitForSelector(){},async evaluate(){s.evals++;if(opt.afterEval)s.current=opt.afterEval;return opt.links??[]},url:()=>s.current}
      return fn(page)
    }
  }
  return {...h,pageCalls:s}
}

function fishSetup(over={}){
  const file=join(mkdtempSync(join(tmpdir(),'fish-accept-')),'state.json')
  const cfg={accounts:{bili:'a',douyin:'d'},owners:[['qq','q','o']],groups:[['qq','q','g']],write:true,auto:true,topics:['猫'],share:true,daily:20,requests:30,coins:1,reply:true}
  const calls={inspect:0,search:0,post:0,publish:0}
  const platform={inspect:async id=>{calls.inspect++;return {id,author:'author1',frames:['visual'],public:true}},search:async()=>{calls.search++;return ['BV1234567890']},post:async x=>{calls.post++;return over.post?over.post(x):{confirmed:true,id:'12345'}}}
  const deps={file,cfg,platforms:{bili:platform,douyin:platform},understand:async()=> 'visual猫',talk:async({history,text})=>'聊',publish:async x=>{calls.publish++;return over.publish?over.publish(x):{ok:true,receipts:[{ids:['qq1']}]}}}
  return {fish:createFish(deps),deps,cfg,platform,calls}
}

test('搜索适配：同域其他关键词/空关键词页拒绝，关键词一致的同域页才接受',async()=>{
  const direct=async(redirect,topic='猫',opt={})=>{
    let evals=0
    const ctx={platformAccounts:{status:()=>({state:opt.state??'public'}),withPage:async(site,fn,onBlocked)=>fn({goto:async()=>{},waitForSelector:async()=>{},evaluate:async()=>{evals++;if(opt.afterEval)page.current=opt.afterEval;return ['https://www.douyin.com/video/111111']},url:()=>page.current})}}
    const page={current:redirect}
    try{return {ids:await adapters(ctx).douyin.search(topic),evals}}catch(e){return {error:e.message,evals}}
  }
  for(const url of ['https://www.douyin.com/search/狗?type=video','https://www.douyin.com/search/?type=video','https://www.douyin.com/search?type=video','https://www.douyin.com/search/猫/狗?type=video','https://www.douyin.com/search/%E7%8B%97?type=video']){
    const r=await direct(url);assert.match(r.error,/关键词不一致/);assert.equal(r.evals,0)
  }
  for(const url of ['https://www.douyin.com/login?next=x','https://sso.douyin.com/search/猫','https://www.douyin.com/video/111111','http://www.douyin.com/search/猫?type=video']){
    const r=await direct(url);assert.match(r.error,/登录|验证/);assert.equal(r.evals,0)
  }
  for(const state of ['login','verify','restricted']){
    const r=await direct('https://www.douyin.com/search/猫?type=video','猫',{state});assert.match(r.error,/登录|验证/);assert.equal(r.evals,0)
  }
  for(const url of ['https://www.douyin.com/search/%E7%8C%AB?type=video','https://www.douyin.com/search/猫?type=video','https://www.douyin.com/search/%e7%8c%ab?type=video','https://www.douyin.com/search/猫/?type=video','https://www.douyin.com/search/%E7%8C%AB?type=video&from=x']){
    const r=await direct(url);assert.deepEqual(r.ids,['111111']);assert.equal(r.evals,1)
  }
  const spaced=await direct(searchURL('猫 狗'),'猫 狗');assert.deepEqual(spaced.ids,['111111'])
  const r1=await direct('https://www.douyin.com/search/猫?type=video','猫 狗');assert.match(r1.error,/关键词不一致/)
  const r2=await direct(searchURL('猫/狗'),'猫/狗');assert.deepEqual(r2.ids,['111111'])
  const r3=await direct(searchURL('a+b&c=d'),'a+b&c=d');assert.deepEqual(r3.ids,['111111'])
  const r4=await direct('https://www.douyin.com/search/%E7%8C%AB?type=video','猫',{afterEval:'https://www.douyin.com/search/狗?type=video'})
  assert.match(r4.error,/关键词不一致/);assert.equal(r4.evals,1)
})

test('搜索入口：关键词不一致的跳转不泄露链接也不误报登录；一致才成功',async()=>{
  const call=(h,query,user='123',priv=true,id='1',authority=priv?5:1)=>h.run('fish_search_douyin',{query},user,priv,id,authority)
  for(const redirect of ['https://www.douyin.com/search/狗?type=video','https://www.douyin.com/search/?type=video','https://www.douyin.com/search?type=video','https://www.douyin.com/search/猫/狗?type=video','https://www.douyin.com/search/%E7%8B%97?type=video','https://www.douyin.com/login?next=1']){
    const h=searchHost({links:[dy,dy2],redirect}),out=await call(h,'猫')
    assert.match(out,/无法确认|登录|验证/);assert.doesNotMatch(out,/video\/\d/);assert.doesNotMatch(out,/抖音搜索/);assert.equal(h.pageCalls.pages,1)
  }
  const bad=searchHost({links:[dy,dy2],redirect:'https://www.douyin.com/search/狗?type=video'}),bo=await call(bad,'猫')
  assert.doesNotMatch(bo,/登录|验证/)
  assert.equal(bad.pageCalls.gotos.length,1);assert.equal(bad.pageCalls.evals,0)
  const late=searchHost({links:[dy,dy2],afterEval:'https://www.douyin.com/search/狗?type=video'}),lo=await call(late,'猫')
  assert.match(lo,/无法确认/);assert.doesNotMatch(lo,/video\/\d|登录|验证/);assert.equal(late.pageCalls.evals,1)
  for(const redirect of [undefined,'https://www.douyin.com/search/猫?type=video','https://www.douyin.com/search/%e7%8c%ab?type=video','https://www.douyin.com/search/猫/?type=video']){
    const h=searchHost({links:[dy,dy2],...(redirect?{redirect}:{})}),out=await call(h,'猫')
    assert.match(out,/抖音搜索「猫」/);assert.match(out,/video\/123456789/);assert.match(out,/video\/222222/);assert.equal(h.pageCalls.pages,1);assert.equal(h.pageCalls.evals,1)
    assert.equal(h.pageCalls.site,'抖音');assert.equal(h.pageCalls.gotos[0],searchURL('猫'))
  }
  for(const topic of ['猫/狗','a+b&c=d','猫?狗#1','猫 狗','100%猫']){
    const h=searchHost({links:[dy]}),out=await call(h,topic)
    assert.match(out,/抖音搜索「/);assert.match(out,/video\/123456789/);assert.equal(h.pageCalls.pages,1);assert.equal(h.pageCalls.gotos[0],searchURL(topic))
  }
})

test('搜索入口：仅主人私聊可用；群聊、越权、关闭、依赖缺失与非法关键词均不调用平台',async()=>{
  const h=searchHost({links:[dy]}),unmounted='工具未挂载'
  assert.equal(await h.run('fish_search_douyin',{query:'猫'},'88',true),unmounted);assert.equal(h.pageCalls.pages,0)
  assert.equal(await h.run('fish_search_douyin',{query:'猫'},'123',true,'1',4),unmounted);assert.equal(h.pageCalls.pages,0)
  assert.equal(await h.run('fish_search_douyin',{query:'猫'},'123',true,'1',5,{bot:{id:'other',selfId:'555'}}),unmounted);assert.equal(h.pageCalls.pages,0)
  assert.equal(await h.run('fish_search_douyin',{query:'猫'},'123',true,'1',5,{platform:'bilibili'}),unmounted);assert.equal(h.pageCalls.pages,0)
  assert.equal(await h.run('fish_search_douyin',{query:'猫'},'123',false,'1',5),unmounted);assert.equal(h.pageCalls.pages,0)
  assert.equal(await h.run('fish_search_douyin',{query:'猫'},'77',false,'1',1),unmounted);assert.equal(h.pageCalls.pages,0)
  assert.equal(await h.run('fish_search_douyin',{query:'猫'},'123',false,'1',5,{target:{type:'group',id:'777',platform:'qq',botId:'bot'}}),unmounted);assert.equal(h.pageCalls.pages,0)
  for(const q of ['','   ','猫\u0007狗','猫'.repeat(61)]){
    const out=await h.run('fish_search_douyin',{query:q},'123',true);assert.doesNotMatch(out,/video\/\d/);assert.doesNotMatch(out,/抖音搜索/);assert.equal(h.pageCalls.pages,0)
  }
  for(const cfg of [{auto:false,write:false,share:false,reply:false},{auto:true,write:false,share:false,reply:false}]){
    const x=searchHost({links:[dy],config:cfg}),out=await x.run('fish_search_douyin',{query:'猫'},'123',true)
    assert.match(out,/抖音搜索「猫」/);assert.match(out,/video\/123456789/);assert.equal(x.pageCalls.pages,1)
  }
  const off=searchHost({links:[dy],config:{douyin:false}});assert.match(await off.run('fish_search_douyin',{query:'猫'},'123',true),/开启抖音/);assert.equal(off.pageCalls.pages,0)
  const no=searchHost({noService:true});assert.match(await no.run('fish_search_douyin',{query:'猫'},'123',true),/共享浏览器/);assert.equal(no.pageCalls.pages,0)
  no.ctx.platformAccounts={status:()=>({state:'public'})};assert.match(await no.run('fish_search_douyin',{query:'猫'},'123',true),/共享浏览器/);assert.equal(no.pageCalls.pages,0)
  h.ctx.signal={aborted:true};const n1=h.out.length,r1=await h.run('fish_search_douyin',{query:'猫'},'123',true);assert.equal(r1,unmounted);assert.equal(h.out.length,n1);assert.equal(h.pageCalls.pages,0);h.ctx.signal=null
  h.ctx.scope={isActive:false};const n2=h.out.length,r2=await h.run('fish_search_douyin',{query:'猫'},'123',true);assert.equal(r2,unmounted);assert.equal(h.out.length,n2);assert.equal(h.pageCalls.pages,0);h.ctx.scope=null
  const s60=searchHost({links:[dy]}),out60=await s60.run('fish_search_douyin',{query:'猫'.repeat(60)},'123',true)
  assert.match(out60,/抖音搜索「/);assert.equal(s60.pageCalls.pages,1);assert.equal(s60.pageCalls.evals,1)
})

test('分享回执：空/空白/空对象/混合编号不算成功且不自动重发；合法回执记 sent',async()=>{
  const explore=()=>{const d=fishSetup();return {...d,row:d.fish.explore('bili')}}
  const bad=[
    {ok:true,receipts:[{ids:['']}]},
    {ok:true,receipts:[{ids:['   ']}]},
    {ok:true,receipts:[{ids:[null]}]},
    {ok:true,receipts:[{ids:[123]}]},
    {ok:true,receipts:[{ids:[]}]},
    {ok:true,receipts:[]},
    {ok:true,receipts:[{}]},
    {ok:true,receipts:{}},
    {ok:true,receipts:[{ids:['qq1']},{ids:['']}]},
    {ok:true,receipts:[{ids:['qq1',null]}]},
    {ok:true},
    {ok:'true',receipts:[{ids:['qq1']}]},
    {ok:false,receipts:[{ids:['qq1']}]},
    {receipts:[{ids:['qq1']}]}
  ]
  for(const ret of bad){
    const s=fishSetup({publish:async()=>ret}),row=await s.fish.explore('bili')
    assert.equal(row.status,'unconfirmed');assert.equal(row.receipts,undefined);assert.equal(s.calls.publish,1)
    const f=createFish(s.deps);assert.equal(await f.explore('bili'),undefined);assert.equal(s.calls.publish,1)
    const d=f.diary()[0];assert.equal(d.status,'unconfirmed');assert.equal(d.receipts,undefined)
  }
  {
    const s=fishSetup({publish:async()=>undefined}),row=await s.fish.explore('bili')
    assert.equal(row.status,'recorded');assert.equal(s.calls.publish,1)
    const f=createFish(s.deps);assert.equal(await f.explore('bili'),undefined);assert.equal(s.calls.publish,1)
    assert.equal(f.diary()[0].status,'recorded')
  }
  {
    const s=fishSetup();s.cfg.share=false
    const row=await s.fish.explore('bili');assert.equal(row.status,'recorded');assert.equal(s.calls.publish,0)
    const f=createFish(s.deps);assert.equal(await f.explore('bili'),undefined);assert.equal(s.calls.publish,0)
  }
  {
    const s=fishSetup({publish:async()=>{throw Error('平台超时')}}),row=await s.fish.explore('bili')
    assert.equal(row.status,'unconfirmed');assert.equal(row.receipts,undefined);assert.equal(s.calls.publish,1)
    const f=createFish(s.deps);assert.equal(await f.explore('bili'),undefined);assert.equal(s.calls.publish,1)
    assert.equal(f.diary()[0].status,'unconfirmed')
  }
  {
    const s=fishSetup({publish:async()=>({ok:true,receipts:[{ids:['qq1'],channel:'group:66',bot:'q'}]})})
    const row=await s.fish.explore('bili')
    assert.equal(row.status,'sent');assert.equal(row.receipts[0].ids[0],'qq1');assert.equal(s.calls.publish,1)
    const f=createFish(s.deps);assert.equal(await f.explore('bili'),undefined);assert.equal(s.calls.publish,1)
    const d=f.diary()[0];assert.equal(d.status,'sent');assert.equal(d.receipts[0].ids[0],'qq1')
  }
})

test('批准回执：空/空白/空数组/缺编号记 unknown；合法才 done 且不再重试',async()=>{
  const grp={platform:'qq',bot:'q',kind:'group',chat:'g',user:'x',id:'1'},o={platform:'qq',bot:'q',kind:'private',chat:'o',user:'o',id:'o'}
  const bad=[{confirmed:true,id:''},{confirmed:true,id:'   '},{confirmed:true,id:[]},{confirmed:true,id:{}},{confirmed:true},{confirmed:false,id:'12345'},{id:'12345'}]
  for(const ret of bad){
    const s=fishSetup({post:()=>ret}),k=s.fish.request(grp,'comment',video,'原文').key
    const row=await s.fish.approve(o,k);assert.equal(row.state,'unknown');assert.equal(row.receipt,undefined);assert.equal(s.calls.post,1)
    await assert.rejects(()=>s.fish.approve(o,k));assert.equal(s.calls.post,1)
    const f=createFish(s.deps);await assert.rejects(()=>f.approve(o,k));assert.equal(s.calls.post,1)
    assert.equal(f.status(o,k).state,'unknown');assert.equal(f.status(o,k).receipt,undefined)
  }
  {
    const s=fishSetup(),k=s.fish.request(grp,'comment',video,'原文').key
    const row=await s.fish.approve(o,k);assert.equal(row.state,'done');assert.equal(row.receipt,'12345');assert.equal(s.calls.post,1)
    await assert.rejects(()=>s.fish.approve(o,k));assert.equal(s.calls.post,1)
    const f=createFish(s.deps);await assert.rejects(()=>f.approve(o,k));assert.equal(s.calls.post,1)
    assert.equal(f.status(o,k).state,'done');assert.equal(f.status(o,k).receipt,'12345')
  }
  {
    const s=fishSetup(),k=s.fish.request(grp,'comment',video,'原文').key;s.cfg.write=false
    await assert.rejects(()=>s.fish.approve(o,k));assert.equal(s.calls.post,0)
    const f=createFish(s.deps);assert.equal(f.status(o,k).state,'pending')
  }
})

test('B站私信回复：空/空白/空数组/混合编号记 unknown 且重启不重发；合法才 done',async()=>{
  for(const ids of [[''],['  '],[],['1',''],['1',null],[null],'1']){
    const h=makeHost();await h.bili('m1',ids);await h.bili('m1',ids);await h.bili('m2',ids)
    assert.deepEqual(h.biliSends.map(x=>x.msgId),['m1','m2']);assert.deepEqual(Object.values(h.db().inbox),['unknown','unknown'])
    assert.deepEqual(h.db().history,{})
    const h2=makeHost({dir:h.dir});await h2.bili('m1',ids);assert.equal(h2.biliSends.length,0)
    assert.deepEqual(Object.values(h2.db().inbox),['unknown','unknown'])
  }
  for(const ids of [['1'],['1','2']]){
    const h=makeHost();await h.bili('m1',ids);await h.bili('m1',ids);await h.bili('m2',ids)
    assert.deepEqual(h.biliSends.map(x=>x.msgId),['m1','m2'])
    const d=h.db();assert.deepEqual(Object.values(d.inbox),['done','done']);assert.equal(Object.keys(d.history).length,1)
    const h2=makeHost({dir:h.dir});await h2.bili('m1',ids);assert.equal(h2.biliSends.length,0)
    assert.deepEqual(Object.values(h2.db().inbox),['done','done'])
  }
})

const reqTool=async(h,text,user='77',id='1')=>(await h.run('fish_request_action',{action:'comment',url:link,text},user,false,id)).split(' ')[0]
const ownTool=(h,name,args,id='9')=>h.run(name,args,'123',true,id)
const decTool=(h,id,decision,msg='9')=>ownTool(h,'fish_decide_request',{code:id,decision},msg)
const waitTool=(h,id,msg='3')=>h.run('fish_check_progress',{code:id},'77',false,msg)
test('审批提示：已确认/已拒绝/结果未知即时显示当前状态且不再调平台',async()=>{
  {
    const h=makeHost(),id=await reqTool(h,'原文')
    const ok=await decTool(h,id,'approve','9');assert.match(ok,/已确认/);assert.match(ok,/回执 12345/);assert.equal(h.posts.length,1)
    const again=await decTool(h,id,'approve','10');assert.match(again,/已确认/);assert.equal(h.posts.length,1)
    const rej=await decTool(h,id,'reject','11');assert.match(rej,/已确认/);assert.match(rej,/回执 12345/);assert.doesNotMatch(rej,/未能确认/);assert.equal(h.posts.length,1)
    assert.match(await waitTool(h,id,'3'),/已确认/);assert.equal(h.posts.length,1)
  }
  {
    const h=makeHost(),id=await reqTool(h,'原文')
    assert.match(await decTool(h,id,'reject','9'),/已拒绝/);assert.equal(h.posts.length,0)
    const ap=await decTool(h,id,'approve','10');assert.match(ap,/已拒绝/);assert.doesNotMatch(ap,/未能确认/);assert.equal(h.posts.length,0)
    assert.match(await decTool(h,id,'reject','11'),/已拒绝/);assert.equal(h.posts.length,0)
    assert.equal(h.inspects.length,0)
  }
  {
    const h=makeHost({comment:()=>{throw Error('登录已失效，平台明确拒绝')}}),id=await reqTool(h,'原文')
    const ap=await decTool(h,id,'approve','9')
    assert.match(ap,/结果不明，请站内核对，勿重试/);assert.doesNotMatch(ap,/登录已失效|平台明确拒绝|未能确认/);assert.equal(h.posts.length,1)
    const again=await decTool(h,id,'approve','10');assert.match(again,/结果不明/);assert.doesNotMatch(again,/未能确认/);assert.equal(h.posts.length,1)
    const rej=await decTool(h,id,'reject','11');assert.match(rej,/结果不明/);assert.doesNotMatch(rej,/未能确认/);assert.equal(h.posts.length,1)
    const pg=await waitTool(h,id,'3');assert.match(pg,/结果不明/);assert.doesNotMatch(pg,/登录已失效|平台明确拒绝/);assert.equal(h.posts.length,1)
  }
  {
    const h=makeHost(),id=await reqTool(h,'原文')
    h.config.write=false
    assert.match(await decTool(h,id,'approve','9'),/未开启发布/);assert.equal(h.posts.length,0);assert.equal(h.inspects.length,0)
    h.config.write=true
    assert.match(await decTool(h,id,'approve','10'),/已确认/);assert.equal(h.posts.length,1)
  }
})

test('审批业务提示：额度、上限、重复内容、账号变化与二次复核，未知异常只给通用兜底',async()=>{
  {
    const h=makeHost({config:{daily:1}})
    const id1=await reqTool(h,'甲'),id2=await reqTool(h,'乙','78','2')
    assert.match(await decTool(h,id1,'approve','9'),/已确认/);assert.equal(h.posts.length,1)
    const out=await decTool(h,id2,'approve','10');assert.match(out,/今日互动已达上限/);assert.doesNotMatch(out,/未能确认/);assert.equal(h.posts.length,1)
    assert.match(await decTool(h,id2,'reject','11'),/已拒绝/);assert.equal(h.posts.length,1)
  }
  {
    const h=makeHost({config:{daily:20}})
    const id1=await reqTool(h,'一样'),id2=await reqTool(h,'一样','78','2')
    assert.match(await decTool(h,id1,'approve','9'),/已确认/);assert.equal(h.posts.length,1)
    const out=await decTool(h,id2,'approve','10')
    assert.match(out,/已执行或待核对/);assert.match(out,/凭原编号查询进度/);assert.doesNotMatch(out,/未能确认/);assert.equal(h.posts.length,1)
    assert.match(await decTool(h,id2,'reject','11'),/已拒绝/);assert.equal(h.posts.length,1)
  }
  {
    const h=makeHost({config:{requests:1}})
    assert.match(await h.run('fish_request_action',{action:'comment',url:link,text:'一'},'77',false,'1'),/^[a-f0-9]{24} /)
    const out=await h.run('fish_request_action',{action:'comment',url:link,text:'二'},'77',false,'2');assert.match(out,/今日申请已达上限/);assert.doesNotMatch(out,/未能确认/);assert.equal(h.posts.length,0);assert.equal(h.inspects.length,0)
  }
  {
    const h=makeHost(),id=await reqTool(h,'原文')
    h.config.bili='98'
    const out=await decTool(h,id,'approve','9')
    assert.match(out,/发布账号已变化/);assert.doesNotMatch(out,/未能确认/);assert.equal(h.posts.length,0);assert.equal(h.inspects.length,0)
    assert.match(await decTool(h,id,'reject','10'),/已拒绝/)
  }
  {
    const h=makeHost({internal:()=>{throw Error('内部数据库出错 secret_detail')}})
    const id=await reqTool(h,'原文')
    const out=await decTool(h,id,'approve','9')
    assert.match(out,/未能确认/);assert.doesNotMatch(out,/内部数据库|secret_detail|平台数据无法确认/);assert.equal(h.posts.length,0)
  }
  {
    const h=makeHost({internal:()=>{h.config.groups=[];return {bvid:'BV1234567890',owner:{mid:'author1'},title:'视频标题'}}})
    const id=await reqTool(h,'原文')
    const out=await decTool(h,id,'approve','9')
    assert.match(out,/未能确认/);assert.doesNotMatch(out,/仅允许主人私聊或已授权群/);assert.equal(h.posts.length,0)
  }
  {
    const h=makeHost(),random='a'.repeat(24)
    const o1=await decTool(h,random,'approve','9');assert.match(o1,/未能确认/);assert.doesNotMatch(o1,/权限不足|不存在/);assert.equal(h.posts.length,0)
    const o2=await decTool(h,random,'reject','10');assert.match(o2,/未能确认/);assert.doesNotMatch(o2,/权限不足|不存在/);assert.equal(h.posts.length,0)
    assert.equal(h.inspects.length,0)
    const id=await reqTool(h,'原文')
    const g=await h.run('fish_decide_request',{code:id,decision:'approve'},'77',false,'3',1);assert.equal(g,'工具未挂载');assert.doesNotMatch(g,/权限不足/);assert.equal(h.posts.length,0)
    const s=await h.run('fish_decide_request',{code:id,decision:'approve'},'88',true,'4');assert.equal(s,'工具未挂载');assert.equal(h.posts.length,0)
    assert.equal(h.inspects.length,0)
  }
})

test('审批提示：超时后批准与拒绝均显示已过期，不误报失败也不调平台',async t=>{
  const h=makeHost(),id=await reqTool(h,'原文')
  const now=Date.now();t.mock.method(Date,'now',()=>now+600001)
  const ap=await decTool(h,id,'approve','9')
  assert.match(ap,/已过期/);assert.doesNotMatch(ap,/未能确认/);assert.match(await decTool(h,id,'reject','10'),/已过期/);assert.doesNotMatch(await decTool(h,id,'reject','11'),/未能确认/)
  const pending=await ownTool(h,'fish_list_pending',{},'12');assert.match(pending,/暂无待审/);assert.equal(pending.includes(id),false)
  assert.match(await waitTool(h,id,'3'),/已过期/)
  assert.equal(h.posts.length,0);assert.equal(h.inspects.length,0)
})

function tickHost(over={}){
  const dir=over.dir??mkdtempSync(join(tmpdir(),'fish-accept-'))
  const botCalls=[],asks=[],gots=[],warns=[],botGets=[],evals=[]
  const config={platform:'qq',instance:'bot',owner:'123',self:'555',bili:'99',biliOwner:'42',douyin:true,groups:['123456789'],write:true,reply:true,requests:3,daily:20,auto:true,share:true,topics:['测试'],shareGroup:'123456789',shareChannel:'123456789',...(over.config??{})}
  const bot={id:'bot',platform:'qq',selfId:'555',status:'online',...(over.bot??{})}
  bot.sendMessage=async(...args)=>{botCalls.push(args);if(over.send)return over.send(...args);if('receipt' in over)return over.receipt;return {message_id:456}}
  const state={url:''}
  const page={url:()=>state.url,async goto(u){state.url=String(u);gots.push(String(u));return {ok:true}},async waitForSelector(){return true},async evaluate(script){const s=String(script);evals.push(s.slice(0,24));if(s.includes('application/ld+json'))return true;if(s.includes('currentSrc'))return {data:'AAAAAAAA',url:state.url};if(s.includes('querySelectorAll')&&s.includes('href'))return over.links??['https://www.douyin.com/video/123456789'];throw Error('unexpected evaluate: '+s.slice(0,60))}}
  const ctx={config,dataDir:()=>dir,
    command(){return {description(){return this},authority(){return this},action(fn){ctx.commandFn=fn}}},
    middleware(fn){ctx.mid=fn},setInterval(fn){ctx.tick=fn},logger:{warn(x){warns.push(String(x))}},
    ask:async o=>{asks.push(o);return '关于测试的公开画面摘要'},
    bots:{get:(instance,platform)=>{botGets.push([instance,platform]);if(over.getBot)return over.getBot(instance,platform);return instance===config.instance&&platform===config.platform?bot:undefined}},
    bilbili:undefined,
    platformAccounts:{status:()=>({state:'signedIn'}),withPage:async(site,fn)=>fn(page)}
  }
  const fish=install(ctx,config,x=>x)
  return {dir,ctx,config,fish,asks,gots,warns,botCalls,botGets,evals,db:()=>existsSync(join(dir,'fish.json'))?JSON.parse(readFileSync(join(dir,'fish.json'),'utf8')):{diary:[],inbox:{},history:{},jobs:{},seen:{},scores:{}}}
}

test('定时器全路径：裸群号发送成功，{message_id:456} 归一回执并记 sent，重启不重发',async t=>{
  let now=FIXED;t.mock.method(Date,'now',()=>now)
  const h=tickHost();await h.ctx.tick()
  assert.deepEqual(h.botGets,[['bot','qq']]);assert.equal(h.botCalls.length,1)
  const args=h.botCalls[0]
  assert.equal(args[0],'123456789');assert.match(args[1],/鱼游记 · 关于测试的公开画面摘要/);assert.match(args[1],/video\/123456789/);assert.equal(args.length,3)
  assert.deepEqual(Object.values(args[2]??{}),[true]);assert.equal(Object.keys(args[2]??{}).length,1)
  assert.equal(h.warns.length,0);assert.equal(h.asks.length,1);assert.equal(h.gots.length,2)
  assert.equal(h.gots[0],searchURL('测试'));assert.equal(h.gots[1],dy)
  const db=h.db(),row=db.diary[0]
  assert.equal(row.status,'sent');assert.equal(row.url,dy);assert.match(row.summary,/测试/)
  assert.equal(row.receipts.length,1);assert.deepEqual(row.receipts[0].ids,['456']);assert.equal(row.receipts[0].channel,'123456789')
  assert.equal(typeof row.receipts[0].bot,'string')
  await h.ctx.tick();assert.equal(h.botCalls.length,1);assert.equal(h.db().diary.length,1)
  now=FIXED+6*3600000
  const h2=tickHost({dir:h.dir});await h2.ctx.tick()
  assert.equal(h2.botCalls.length,0);assert.equal(h2.db().diary.length,1);assert.equal(h2.db().diary[0].status,'sent')
  assert.deepEqual(h2.db().diary[0].receipts[0].ids,['456'])
})

test('定时器全路径：回执只接受 SDK 有效形态；错误、模拟、排队、跳过、取消、空与混合编号均不确认且不重发',async t=>{
  let now=FIXED;t.mock.method(Date,'now',()=>now)
  const good=[
    [{message_id:456},['456']],
    [{id:457},['457']],
    [{message_id:'458'},['458']],
    [['m1','m2'],['m1','m2']],
    [[{message_id:456},{message_id:457}],['456','457']],
    [[{id:'a'},'b'],['a','b']],
    ['459',['459']],
    [460,['460']],
    [{message_id:456,simulated:false,queued:false,skipped:false,cancelled:false,ok:true},['456']]
  ]
  for(const [receipt,expected] of good){
    const h=tickHost({receipt});await h.ctx.tick()
    const row=h.db().diary[0]
    assert.equal(h.botCalls.length,1);assert.equal(row.status,'sent');assert.deepEqual(row.receipts[0].ids,expected);assert.equal(row.receipts[0].channel,'123456789')
  }
  const bad=[
    {ok:false,message_id:456},
    {ok:false,receipts:[{ids:['456']}]},
    {simulated:true,message_id:456},
    {queued:true,message_id:456},
    {skipped:true,message_id:456},
    {cancelled:true,message_id:456},
    {error:'发送失败',message_id:456},
    {status:'error',message_id:456},
    {message_id:''},
    {message_id:'   '},
    {message_id:'1 2'},
    {message_id:0},
    {message_id:-5},
    {message_id:1.5},
    {message_id:null},
    {message_id:456,simulated:true},
    {message_id:456,queued:true},
    {id:'456',ok:false},
    ['1',''],
    ['1','   '],
    ['1','2 3'],
    ['1',null],
    [],
    ['1',{ok:false,message_id:456}],
    ['1',{simulated:true,message_id:456}],
    ['1',{cancelled:true,message_id:456}],
    {ok:true},
    {},
    {receipts:[{ids:['456']}]},
    null,
    undefined,
    '',
    '   ',
    0,
    -1,
    true,
    false,
    {id:'456',simulated:true},
  ]
  for(const receipt of bad){
    const h=tickHost({receipt});await h.ctx.tick()
    const row=h.db().diary[0]
    assert.equal(h.botCalls.length,1);assert.equal(row.status,'unconfirmed');assert.equal(row.receipts,undefined);assert.equal(h.warns.length,0)
  }
  {
    const h=tickHost({send:()=>{throw Error('网络超时')}});await h.ctx.tick()
    const row=h.db().diary[0];assert.equal(h.botCalls.length,1);assert.equal(row.status,'unconfirmed');assert.equal(row.receipts,undefined);assert.equal(h.warns.length,0)
    now=FIXED+6*3600000
    const h2=tickHost({dir:h.dir});await h2.ctx.tick()
    assert.equal(h2.botCalls.length,0);assert.equal(h2.db().diary[0].status,'unconfirmed');assert.equal(h2.db().diary[0].receipts,undefined)
  }
  {
    const h=tickHost({receipt:{simulated:true,message_id:456}});await h.ctx.tick()
    assert.equal(h.db().diary[0].status,'unconfirmed')
    now=FIXED+24*3600000
    const h2=tickHost({dir:h.dir});await h2.ctx.tick()
    assert.equal(h2.botCalls.length,0);assert.equal(h2.db().diary[0].status,'unconfirmed')
  }
})

test('定时器全路径：错频道、带前缀、错群号、白名单外或机器人不符一律零发送',async t=>{
  let now=FIXED;t.mock.method(Date,'now',()=>now)
  const zero=[
    {config:{shareChannel:'group:123456789'}},
    {config:{shareGroup:'123456790'}},
    {config:{shareGroup:'999999',shareChannel:'999999'}},
    {config:{shareGroup:'abc',shareChannel:'abc'}},
    {config:{shareGroup:'0123',shareChannel:'0123'}},
    {config:{shareChannel:' 123456789 '}},
    {config:{shareChannel:''}},
    {config:{platform:'wechat'},getBot:()=>tickHostBot({})},
    {bot:{status:'offline'}},
    {bot:{selfId:'999'}},
    {bot:{platform:'wechat'}},
    {bot:{id:'other'}},
    {getBot:()=>undefined}
  ]
  for(const opt of zero){
    const h=tickHost(opt);await h.ctx.tick()
    const row=h.db().diary[0]
    assert.equal(h.botCalls.length,0);assert.equal(row.status,'recorded');assert.equal(row.receipts,undefined);assert.equal(h.asks.length,1);assert.equal(h.warns.length,0)
  }
  {
    const h=tickHost({config:{auto:false}});await h.ctx.tick()
    assert.equal(h.botCalls.length,0);assert.equal(h.asks.length,0);assert.equal(h.gots.length,0);assert.equal(h.db().diary.length,0)
  }
  {
    const h=tickHost({config:{share:false}});await h.ctx.tick()
    const row=h.db().diary[0];assert.equal(h.botCalls.length,0);assert.equal(row.status,'recorded');assert.equal(h.asks.length,1)
  }
})

function tickHostBot(){return {id:'bot',platform:'wechat',selfId:'555',status:'online'}}
