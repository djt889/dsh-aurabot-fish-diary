import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFish, parseVideo } from './lib/fish.mjs'
import { test } from 'node:test'
const link='https://www.bilibili.com/video/BV1234567890?share=foo', dy='https://www.douyin.com/video/123456789'
const msg=(user,id,patch={})=>({platform:'qq',bot:'q',kind:'private',chat:user,user,id,...patch})
const grp=(user,id,chat='g')=>msg(user,id,{kind:'group',chat})
function setup(){
 const file=join(mkdtempSync(join(tmpdir(),'fish-check-')),'state.json'), calls=[]
 const cfg={accounts:{bili:'a',douyin:'d'},owners:[['qq','q','o'],['bili','a','bob']],groups:[['qq','q','g']],write:true,reply:true,auto:true,topics:['猫'],coins:1}
 const platform={inspect:async id=>({id,author:'author1',frames:['visual'],public:true}), search:async()=>['BV1234567890'], post:async x=>{calls.push(x);return {confirmed:true,id:'receipt'}},reply:async x=>{calls.push(x);return {confirmed:true,id:'r'}}}
 const deps={file,cfg,platforms:{bili:platform,douyin:platform},understand:async v=>v.frames[0]+'猫',talk:async ({history,text})=>history.length+text,publish:async x=>{calls.push(x);return {ok:true,receipts:[{ids:['qq1']}]}}}
 return {fish:createFish(deps),deps,platform,calls,cfg}
}
test('只认规范视频，不接受仿冒链接、账号信息或多链接',()=>{
 assert.equal(parseVideo(link).id,'BV1234567890');assert.equal(parseVideo(dy).site,'douyin')
 for(const x of [link.replace('.com','.com.fake'),link+' '+dy,'https://evil@www.douyin.com/video/123456789','http://127.0.0.1/','https://v.douyin.com/abc/'])assert.throws(()=>parseVideo(x))
})
test('同名陌生人、不同机器人、主人和群聊分区；跨平台主人仅共享主动标记的摘要',()=>{
 const {fish}=setup(),owner=msg('o','1'),b=msg('bob','2',{platform:'bili',bot:'a'})
 fish.remember(owner,'私事');fish.remember(owner,'喜欢猫',true)
 assert.deepEqual(fish.history(b),['喜欢猫']); assert.deepEqual(fish.history(grp('o','3')),[])
 assert.deepEqual(fish.history({...b,bot:'other'}),[]);assert.deepEqual(fish.history({...b,user:'someone'}),[])
 assert.throws(()=>fish.remember(grp('o','4'),'群内秘密',true));assert.throws(()=>fish.history({...owner,user:''}))
})
test('陌生人能原路私聊，不能获得主人操作权，同消息重放只回一次',async()=>{
 const {fish,calls}=setup(),a=msg('x','1',{platform:'douyin',bot:'d'}),b={...a,user:'y',chat:'y'}
 await fish.inbox(a,'我叫甲'); await fish.inbox(a,'我叫甲');await fish.inbox(b,'你好');assert.deepEqual(calls.map(c=>[c.to,c.text]),[['x','0我叫甲'],['y','0你好']]);assert.throws(()=>fish.request(a,'follow',link))
})
test('群友只能在白名单群明确申请，审批绑定原作者，拒绝越权及并发重放',async()=>{
 const {fish,calls}=setup();assert.throws(()=>fish.request(grp('x','1','other'),'follow',link));assert.throws(()=>fish.request(grp('x','1'),'coin',dy))
 const r=fish.request(grp('x','1'),'follow',link);assert.equal(calls.length,0);assert.equal(fish.request(grp('x','1'),'follow',link).key,r.key)
 await assert.rejects(()=>fish.approve(grp('o','3'),r.key));await assert.rejects(()=>fish.approve(msg('x','3'),r.key))
 const results=await Promise.allSettled([fish.approve(msg('o','4'),r.key),fish.approve(msg('o','5'),r.key)])
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(calls.length,1);assert.equal(calls[0].target,'author1')
})
test('投币预算持久化，平台超时不重投，不能更换账号执行旧请求',async()=>{
 const {fish,platform,deps,cfg}=setup(),o=msg('o','o');platform.post=async()=>{throw Error('timeout')}
 const k=fish.request(grp('x','1'),'coin',link).key;assert.equal((await fish.approve(o,k)).state,'unknown');const f=createFish(deps);await assert.rejects(()=>f.approve(o,k));const k2=f.request(grp('x','2'),'coin',link.replace('7890','7891')).key;await assert.rejects(()=>f.approve(o,k2));cfg.accounts.bili='changed';await assert.rejects(()=>f.approve(o,k2))
})
test('无画面不编造；抖音看画面、群友评论草稿与实际发布文字一致',async()=>{
 const {fish,calls,platform}=setup();assert.equal((await fish.watch(dy)).summary,'visual猫');const r=fish.request(grp('x','1'),'comment',dy,'猫猫好可爱');await fish.approve(msg('o','2'),r.key);assert.equal(calls[0].text,'猫猫好可爱');platform.inspect=async id=>({id,title:'猫'});assert.equal((await fish.watch(dy)).visual,false)
})
test('P5 公开见闻去重，私信不进入群推送，重启不重发',async()=>{
 const {fish,calls,deps}=setup();fish.remember(msg('o','private'),'秘密');await fish.explore('bili');await createFish(deps).explore('bili');assert.equal(calls.length,1);assert.ok(!JSON.stringify(calls).includes('秘密'));assert.equal(fish.diary().length,1);assert.equal(fish.interests()['猫'],1)
})
test('等待平台期间撤销群权限，不得发送',async()=>{
 const {fish,cfg,calls,platform}=setup();const k=fish.request(grp('x','1'),'comment',dy,'不错').key;platform.inspect=async id=>{cfg.groups=[];return {id,author:'a'}};await assert.rejects(()=>fish.approve(msg('o','1'),k));assert.equal(calls.length,0)
})
import {install} from './lib/entry.mjs'
import {adapters} from './lib/platforms.mjs'
function host(){
 const dir=mkdtempSync(join(tmpdir(),'fish-host-')),calls=[],factory=[]
 const config={platform:'qq',instance:'bot',owner:'123',self:'555',bili:'99',biliOwner:'42',douyin:true,groups:['66'],write:true,reply:true,requests:3,daily:1}
 const ctx={config,dataDir:()=>dir,
  tool(fn){factory.push(fn)},
  defineTool(s){return {...s,name:s.name.startsWith('aura-tool-')?s.name:'aura-tool-'+s.name,parameters:{type:'object',properties:s.properties??{},required:s.required??[]},async execute(args){try{return await s.execute(args??{})}catch(e){return {ok:false,message:String(e?.message??e)}}}}},
  middleware(fn){ctx.mid=fn},setInterval(fn){ctx.tick=fn},logger:{warn(){}},bilibili:{accounts:()=>['99'],account(uid){assert.equal(uid,'99');return {internal:async(op,{bvid})=>{assert.equal(op,'getVideoInfo');return {bvid}},comments:{create:async x=>{calls.push(x);return {rpid:'12345'}}}}}},ask:async({text})=>JSON.parse(text).history.join(' ')||'你好'}
 const fish=install(ctx,config,x=>x)
 const where=(user='77',priv=false,id='1',authority=priv?5:1)=>{
  const session={platform:'qq',bot:{id:'bot',selfId:'555'},type:priv?'private':'group',isDirect:priv,target:{type:priv?'private':'group',id:priv?user:'66',platform:'qq',botId:'bot'},userId:user,messageId:id,authority,channelId:priv?'':'group:66'}
  return {session,target:session.target,chat:{kind:session.type,chatId:session.type+':'+session.target.id,userId:user},sessionId:'s',images:[],actors:()=>[user]}
 }
 const mounted=w=>{const list=[];for(const f of factory){for(const t of [].concat(f(w)||[]))list.push(t)}return list}
 const call=async(name,args,user='77',priv=false,id='1',authority=priv?5:1)=>{const t=mounted(where(user,priv,id,authority)).find(x=>x.name==='aura-tool-'+name);if(!t)return {ok:false,message:'工具未挂载'};return t.execute(args??{})}
 const run=async(name,args,user='77',priv=false,id='1',authority=priv?5:1)=>(await call(name,args,user,priv,id,authority)).message
 return {ctx,fish,run,call,where,mounted,calls,config}
}
test('入口：群申请、越权拒绝、原文复核、批准防重、本人查回执、每日上限',async()=>{
 const {run,calls}=host(),o=(name,args)=>run(name,args,'123',true)
 const id=(await run('fish_request_action',{action:'comment',url:link,text:'甲  乙'})).split(' ')[0]
 assert.match(id,/^[a-f0-9]{24}$/);assert.match(await o('fish_list_pending',{}),/甲  乙/)
 assert.doesNotMatch(await run('fish_check_progress',{code:id},'78'),/待审/)
 assert.equal(await run('fish_decide_request',{code:id,decision:'approve'},'123',true,'2',4),'工具未挂载')
 assert.equal(await run('fish_decide_request',{code:id,decision:'approve'},'123'),'工具未挂载')
 assert.equal(calls.length,0)
 assert.match(await o('fish_decide_request',{code:id,decision:'approve'}),/12345/)
 await o('fish_decide_request',{code:id,decision:'approve'})
 assert.equal(calls[0].text,'甲  乙');assert.match(await run('fish_check_progress',{code:id}),/12345/)
 const id2=(await run('fish_request_action',{action:'comment',url:link,text:'第二条'},'77',false,'2')).split(' ')[0];await o('fish_decide_request',{code:id2,decision:'approve'});assert.equal(calls.length,1)
 assert.match(await o('fish_decide_request',{code:id2,decision:'reject'}),/已拒绝/)
})
test('入口：抖音只登记、不冒充发布，B 站私信只给绑定主人摘要',async()=>{
 const {ctx,run,calls}=host();const key=(await run('fish_request_action',{action:'like',url:dy})).split(' ')[0]
 assert.match(await run('fish_decide_request',{code:key,decision:'approve'},'123',true),/没有已接入/);assert.equal(calls.length,0)
 await run('fish_share_summary',{text:'只给主人'},'123',true);const out=[]
 for(const userId of ['42','42','43'])await ctx.mid({platform:'bilibili',bot:{selfId:'99'},isDirect:true,target:{type:'private',id:userId},authority:1,userId,messageId:'11',content:'你好',send:async text=>{out.push([userId,text]);return ['1']}},()=>assert.fail())
 assert.deepEqual(out,[['42','只给主人'],['43','你好']])
})
test('真实适配契约：无 rpid 不算成功；抖音详情校验来源，拒绝跳转',async()=>{
 const a=adapters({bilibili:{accounts:()=>['1'],account:()=>({comments:{create:async()=>({})}})},platformAccounts:{withPage:(site,fn)=>fn({goto:async()=>{},waitForSelector:async()=>{},evaluate:async()=>({data:'jpeg',url:dy+'0'})})}})
 await assert.rejects(()=>a.bili.post({account:'1',action:'comment',video:'BV1234567890',text:'测试'}));await assert.rejects(()=>a.douyin.inspect('123456789'))
})

test('主人批准前换账号、撤权或超时，不能按原申请发送',async t=>{
 const {fish,calls,cfg}=setup(),o=msg('o','o')
 const k=fish.request(grp('x','1'),'comment',link,'原文').key
 cfg.accounts.bili='changed';await assert.rejects(fish.approve(o,k));cfg.accounts.bili='a'
 cfg.owners=[['qq','q','new']];await assert.rejects(fish.approve(msg('new','n'),k));cfg.owners=[['qq','q','o']]
 const now=Date.now();t.mock.method(Date,'now',()=>now+600001)
 assert.equal(fish.status(o,k).state,'expired');assert.equal(fish.pending(o).length,0);await assert.rejects(fish.approve(o,k));assert.equal(calls.length,0)
})
test('审批后进程重建，群友重新提交同一评论也不得再次写入',async()=>{
 const {fish,deps,calls}=setup(),o=msg('o','o')
 const k=fish.request(grp('x','1'),'comment',link,'一样').key
 assert.equal((await fish.approve(o,k)).state,'done')
 const f=createFish(deps);assert.equal(f.status(o,k).receipt,'receipt')
 const k2=f.request(grp('y','2'),'comment',link,'一样').key
 await assert.rejects(f.approve(o,k2));assert.equal(calls.length,1)
})
test('平台账号未登记时拒绝查询和写入，账号移除后不再发布',async()=>{
 let active=true,posts=0
 const a=adapters({bilibili:{accounts:()=>active?['99']:[],account:()=>({internal:async()=>({bvid:'BV1234567890',title:'仅供参考'}),comments:{create:async()=>{posts++;return {rpid:'6'}}}})}})
 const info=await a.bili.inspect('BV1234567890','99');assert.equal(info.title,'仅供参考')
 active=false;await assert.rejects(a.bili.inspect('BV1234567890','99'));await assert.rejects(a.bili.post({account:'99',video:'BV1234567890',action:'comment',text:'离线'}));assert.equal(posts,0)
})
function searchHost(opt={}){
 const h=host(),s={pages:0,evals:0,gotos:[],current:null,site:null}
 h.ctx.platformAccounts={
  status:()=>({state:opt.state??'public'}),
  async withPage(site,fn,signal,onBlocked){
   s.pages++;s.site=site
   if(opt.blocked)onBlocked?.(opt.blocked)
   const page={
    async goto(u){s.gotos.push(u);s.current=opt.redirect??u},
    async waitForSelector(){},
    async evaluate(){s.evals++;if(opt.afterEval)s.current=opt.afterEval;return opt.links??[]},
    url:()=>s.current
   }
   return fn(page)
  }
 }
 return {...h,pageCalls:s}
}
test('主人私聊搜索：清洗关键词、仅同站规范长链接且最多 3 条',async()=>{
 const links=['https://www.douyin.com/video/111111?x=1','https://douyin.com/video/222222','https://www.douyin.com.fake/video/333333',link,'https://www.douyin.com/video/111111?dup=2','https://www.douyin.com/video/444444/','https://www.douyin.com/video/555555','http://www.douyin.com/video/666666','https://user@www.douyin.com/video/777777']
 const {run,pageCalls}=searchHost({links}),out=await run('fish_search_douyin',{query:'  猫   狗  '},'123',true)
 const found=out.match(/https?:\/\/[^\s]+/g)??[]
 assert.deepEqual(found,['https://www.douyin.com/video/111111','https://www.douyin.com/video/222222','https://www.douyin.com/video/444444'])
 assert.match(out,/猫 狗/);assert.equal(pageCalls.pages,1);assert.equal(pageCalls.site,'抖音');assert.equal(pageCalls.gotos.length,1)
 assert.match(pageCalls.gotos[0],/^https:\/\/www\.douyin\.com\/search\/.+type=video$/);assert.doesNotMatch(pageCalls.gotos[0],/ /)
})
test('搜索关键词：拒空、拒控制字符、最多 60 字；非法输入不调用平台',async()=>{
 const {run,pageCalls}=searchHost({links:[]})
 for(const q of ['','   '])assert.match(await run('fish_search_douyin',{query:q},'123',true),/提供搜索关键词/)
 assert.match(await run('fish_search_douyin',{},'123',true),/提供搜索关键词/)
 for(const q of ['猫\u0000','猫\n狗','\t猫','猫\u202e'])assert.match(await run('fish_search_douyin',{query:q},'123',true),/控制字符/)
 assert.match(await run('fish_search_douyin',{query:'字'.repeat(61)},'123',true),/最多 60 字/)
 assert.equal(pageCalls.pages,0)
 assert.match(await run('fish_search_douyin',{query:'字'.repeat(60)},'123',true),/没有找到相关/)
 assert.equal(pageCalls.pages,1)
})
test('搜索边界：非主人私聊、越权主人与抖音关闭均不调用平台',async()=>{
 const {run,config,pageCalls,where,mounted}=searchHost({links:[dy]})
 const has=w=>mounted(w).some(x=>x.name==='aura-tool-fish_search_douyin')
 assert.equal(has(where('88',true)),false)
 assert.equal(has(where('123',true,'9',4)),false)
 assert.equal(has(where('77',false)),false)
 assert.equal(await run('fish_search_douyin',{query:'猫'},'88',true),'工具未挂载')
 assert.equal(pageCalls.pages,0)
 config.douyin=false
 assert.match(await run('fish_search_douyin',{query:'猫'},'123',true),/开启抖音/);assert.equal(pageCalls.pages,0)
})
test('搜索页跳到登录、验证或状态异常：拒绝结果且不读取链接',async()=>{
 const links=[dy,dy.replace('789','790')]
 for(const redirect of ['https://www.douyin.com/login?next=%2Fsearch','https://www.douyin.com/verify?next=%2Fsearch','https://sso.douyin.com/login']){
  const {run,pageCalls}=searchHost({links,redirect}),out=await run('fish_search_douyin',{query:'猫'},'123',true)
  assert.match(out,/登录|验证/);assert.match(out,/拒绝结果/);assert.doesNotMatch(out,/video\/\d/);assert.equal(pageCalls.evals,0)
 }
 const blocked=searchHost({links,blocked:'verify'}),bout=await blocked.run('fish_search_douyin',{query:'猫'},'123',true)
 assert.match(bout,/登录|验证/);assert.match(bout,/拒绝结果/);assert.doesNotMatch(bout,/video\/\d/);assert.equal(blocked.pageCalls.evals,0)
 const later=searchHost({links,afterEval:'https://www.douyin.com/verify?next=%2Fsearch'}),lout=await later.run('fish_search_douyin',{query:'猫'},'123',true)
 assert.match(lout,/登录|验证/);assert.match(lout,/拒绝结果/);assert.doesNotMatch(lout,/video\/\d/);assert.equal(later.pageCalls.evals,1)
 const pre=searchHost({links,state:'login'}),pout=await pre.run('fish_search_douyin',{query:'猫'},'123',true)
 assert.match(pout,/登录|验证/);assert.doesNotMatch(pout,/video\/\d/);assert.equal(pre.pageCalls.pages,0)
})
