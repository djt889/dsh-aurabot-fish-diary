import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFish } from './lib/fish.mjs'
import { test } from 'node:test'
import { install } from './lib/entry.mjs'
const link='https://www.bilibili.com/video/BV1234567890',dy='https://www.douyin.com/video/123456789'
const msg=(user,id,patch={})=>({platform:'qq',bot:'q',kind:'private',chat:user,user,id,...patch})
const grp=(user,id,chat='g')=>msg(user,id,{kind:'group',chat})
const bili=(user,id,patch={})=>({platform:'bili',bot:'a',kind:'private',chat:user,user,id,...patch})
function setup(){
 const file=join(mkdtempSync(join(tmpdir(),'fish-memory-')),'state.json'),calls=[],talks=[]
 const cfg={accounts:{bili:'a',douyin:'d'},owners:[['qq','q','o'],['bili','a','bob']],groups:[['qq','q','g']],write:true,reply:true,auto:true,topics:['猫'],coins:1}
 const platform={inspect:async id=>({id,author:'author1',frames:['visual'],public:true}),search:async()=>['BV1234567890'],post:async x=>{calls.push(x);return {confirmed:true,id:'receipt'}},reply:async x=>{calls.push(x);return {confirmed:true,id:'r'}}}
 const deps={file,cfg,platforms:{bili:platform,douyin:platform},understand:async v=>v.frames[0]+'猫',talk:async({history,text})=>{talks.push({history:[...history],text});return history.join('|')+'/'+text},publish:async x=>{calls.push(x);return {ok:true,receipts:[{ids:['qq1']}]}}}
 return {fish:createFish(deps),deps,platform,calls,talks,cfg}
}
test('记忆分区：平台、机器人账号与主人本地私聊互不可见',()=>{
 const {fish}=setup(),owner=msg('o','1'),b=bili('bob','2'),qb=JSON.stringify(['qq','bot','556'])
 fish.remember(owner,'QQ主人私聊');fish.remember(owner,'跨平台摘要',true);fish.remember(b,'B站主人私聊')
 assert.deepEqual(fish.history(owner),['QQ主人私聊','跨平台摘要'])
 assert.deepEqual(fish.history(b),['B站主人私聊','跨平台摘要'])
 assert.deepEqual(fish.history(msg('o','3',{platform:'bili',bot:'a'})),[])
 assert.deepEqual(fish.history(msg('bob','3')),[])
 assert.deepEqual(fish.history({...b,bot:'other'}),[])
 assert.deepEqual(fish.history({...owner,bot:qb}),[])
 fish.remember({...owner,bot:qb},'另一个QQ机器人')
 assert.deepEqual(fish.history({...owner,bot:qb}),['另一个QQ机器人'])
 assert.deepEqual(fish.history(owner),['QQ主人私聊','跨平台摘要'])
 assert.deepEqual(fish.history({...owner,bot:'q2'}),[])
 assert.throws(()=>fish.remember({...owner,bot:qb},'假共享',true))
 const same={platform:'bili',bot:'q',kind:'private',chat:'o',user:'o',id:'9'}
 fish.remember(same,'另一平台')
 assert.deepEqual(fish.history(same),['另一平台'])
 assert.deepEqual(fish.history(owner),['QQ主人私聊','跨平台摘要'])
})
test('记忆分区：群聊按群与成员隔离，同成员跨群或跨私聊不串，群内不含主人共享',()=>{
 const {fish}=setup(),owner=msg('o','1')
 fish.remember(owner,'主人共享',true)
 fish.remember(grp('x','1','g'),'甲在g');fish.remember(grp('y','2','g'),'乙在g');fish.remember(grp('x','3','g2'),'甲在g2');fish.remember(msg('x','4'),'甲私聊')
 assert.deepEqual(fish.history(grp('x','5','g')),['甲在g'])
 assert.deepEqual(fish.history(grp('y','5','g')),['乙在g'])
 assert.deepEqual(fish.history(grp('x','5','g2')),['甲在g2'])
 assert.deepEqual(fish.history(grp('o','5','g')),[])
 assert.deepEqual(fish.history(grp('x','5','gother')),[])
 assert.deepEqual(fish.history(msg('x','9')),['甲私聊'])
 assert.deepEqual(fish.history(owner),['主人共享'])
 assert.throws(()=>fish.remember(grp('x','6','g'),'群共享',true))
 assert.throws(()=>fish.remember(msg('x','6'),'私聊共享',true))
 assert.deepEqual(fish.history(grp('x','7','g')),['甲在g'])
})
test('陌生人私聊按平台、机器人账号、聊天对象隔离，读不到共享也不能写共享',async()=>{
 const {fish,talks,calls}=setup(),owner=msg('o','1')
 fish.remember(owner,'主人私事');fish.remember(owner,'主人共享',true)
 const sx=bili('x','1'),sy=bili('y','2'),sxOtherBot={...sx,bot:'other'},qs=msg('x','3'),qonly=msg('qonly','7')
 await fish.inbox(sx,'甲来');await fish.inbox(sy,'乙来');await fish.inbox({...sx,id:'5'},'甲又来')
 assert.deepEqual(talks.map(t=>t.history),[[],[],['甲来','/甲来']])
 assert.deepEqual(fish.history(sx),['甲来','/甲来','甲又来','甲来|/甲来/甲又来'])
 assert.deepEqual(fish.history(sy),['乙来','/乙来'])
 assert.ok(!JSON.stringify(fish.history(sx)).includes('主人'))
 assert.ok(!JSON.stringify(fish.history(sy)).includes('主人'))
 await assert.rejects(()=>fish.inbox(sxOtherBot,'换账号'))
 assert.ok(!calls.some(c=>c.to=='x'&&c.text.includes('换账号')))
 assert.deepEqual(fish.history(bili('z','9')),[])
 assert.throws(()=>fish.request(qs,'follow',link))
 assert.throws(()=>fish.remember(qs,'假共享',true))
 assert.throws(()=>fish.request(grp('x','4','gother'),'follow',link))
 fish.remember(qs,'QQ陌生人本地');fish.remember(qonly,'仅QQ陌生人')
 assert.deepEqual(fish.history(qs),['QQ陌生人本地'])
 assert.deepEqual(fish.history(owner),['主人私事','主人共享'])
 assert.deepEqual(fish.history({platform:'bili',bot:'a',kind:'private',chat:'qonly',user:'qonly',id:'8'}),[])
})
test('主人私信：B 站主人只见共享摘要，本地私聊不回流 QQ 主人或陌生人；同消息号跨对象平台不串',async()=>{
 const {fish,talks,calls,cfg}=setup(),owner=msg('o','1'),bo=bili('bob','2'),sx=bili('x','3')
 fish.remember(owner,'QQ本地私聊');fish.remember(owner,'主动共享',true)
 await fish.inbox(bo,'主人问')
 await fish.inbox(sx,'陌生人问')
 const tn=talks.length,cn=calls.length
 await fish.inbox(bo,'主人问')
 assert.equal(talks.length,tn);assert.equal(calls.length,cn)
 assert.deepEqual(talks[0].history,['主动共享'])
 assert.deepEqual(talks[1].history,[])
 await fish.inbox({...sx,chat:'y',user:'y',id:'3'},'换个人')
 assert.deepEqual(talks[2].history,[])
 await fish.inbox({...sx,platform:'douyin',bot:'d',id:'3'},'换平台')
 assert.deepEqual(talks[3].history,[])
 assert.equal(calls.length,4)
 assert.ok(calls.some(c=>c.to=='y'&&c.text.includes('换个人')))
 assert.ok(calls.some(c=>c.account=='d'&&c.text.includes('换平台')))
 assert.deepEqual(fish.history(bo),['主人问','主动共享/主人问','主动共享'])
 assert.deepEqual(fish.history(sx),['陌生人问','/陌生人问'])
 assert.deepEqual(fish.history(owner),['QQ本地私聊','主动共享'])
 assert.ok(!JSON.stringify(fish.history(owner)).includes('主人问'))
 assert.deepEqual(fish.history(bili('bob','9',{bot:'other'})),[])
})
test('跨平台共享边界：只有主人主动共享的摘要可跨平台读，移除主人后不能再读旧共享',()=>{
 const {fish,cfg}=setup(),owner=msg('o','1'),b=bili('bob','2'),sx=bili('x','3'),gs=grp('x','4','g')
 fish.remember(owner,'QQ私聊');fish.remember(b,'B站私聊');fish.remember(owner,'QQ共享',true);fish.remember(b,'B站共享',true)
 assert.deepEqual(fish.history(owner),['QQ私聊','QQ共享','B站共享'])
 assert.deepEqual(fish.history(b),['B站私聊','QQ共享','B站共享'])
 assert.deepEqual(fish.history(sx),[]);assert.deepEqual(fish.history(gs),[])
 assert.throws(()=>fish.remember(sx,'假',true));assert.throws(()=>fish.remember(gs,'假',true))
 cfg.owners=[['qq','q','o']]
 assert.deepEqual(fish.history(b),['B站私聊'])
 assert.ok(!JSON.stringify(fish.history(b)).includes('共享'))
 assert.deepEqual(fish.history(sx),[])
})
test('重启后记忆分区与共享边界保持，私信回执不重放',async()=>{
 const {fish,deps,calls}=setup(),owner=msg('o','1'),b=bili('bob','2'),gx=grp('x','3','g'),sx=bili('x','4')
 fish.remember(owner,'QQ私聊');fish.remember(owner,'共享摘要',true);fish.remember(b,'B站私聊');fish.remember(gx,'群聊');fish.remember(sx,'陌生人私聊')
 await fish.inbox(sx,'私信内容')
 const f=createFish(deps),before=calls.length
 assert.deepEqual(f.history(owner),['QQ私聊','共享摘要'])
 assert.deepEqual(f.history(b),['B站私聊','共享摘要'])
 assert.deepEqual(f.history(gx),['群聊'])
 assert.deepEqual(f.history(sx),['陌生人私聊','私信内容','陌生人私聊/私信内容'])
 assert.deepEqual(f.history(grp('y','5','g')),[])
 assert.deepEqual(f.history({...owner,bot:'other'}),[])
 assert.deepEqual(f.history({...b,user:'stranger'}),[])
 await f.inbox(sx,'私信内容')
 assert.equal(calls.length,before)
})
test('公开见闻按机器人账号分区，不把其他账号的浏览记录混入',async()=>{
 const {fish,cfg}=setup()
 const row=await fish.explore('bili')
 assert.equal(row.account,'a');assert.equal(fish.diary().length,1);assert.equal(fish.diary()[0].account,'a')
 cfg.accounts.bili='b'
 assert.deepEqual(fish.diary(),[])
 await fish.explore('bili')
 assert.equal(fish.diary().length,1);assert.equal(fish.diary()[0].account,'b')
 cfg.accounts.bili='a'
 assert.equal(fish.diary().length,1);assert.equal(fish.diary()[0].account,'a')
})
test('申请键与查询范围：同用户跨群不串，同群友不能查别群申请',()=>{
 const {fish,cfg}=setup();cfg.groups=[['qq','q','g'],['qq','q','g2']];const owner=msg('o','9')
 const a=fish.request(grp('x','1','g'),'comment',link,'同一句')
 const b=fish.request(grp('x','1','g2'),'comment',link,'同一句')
 assert.ok(a.key!==b.key)
 assert.equal(fish.status(grp('x','3','g'),a.key).key,a.key)
 assert.equal(fish.status(owner,b.key).key,b.key)
 assert.throws(()=>fish.status(grp('x','4','g2'),a.key))
})
test('记忆键输入边界：缺失、空串、控制字符、非字符串与未知会话类型一律拒绝',()=>{
 const {fish}=setup(),owner=msg('o','1')
 fish.remember(owner,'共享基线',true)
 assert.throws(()=>fish.history({...owner,platform:''}))
 assert.throws(()=>fish.history({...owner,bot:''}))
 assert.throws(()=>fish.history({...owner,chat:''}))
 assert.throws(()=>fish.history({...owner,user:''}))
 assert.throws(()=>fish.history({...owner,user:'o\n'}))
 assert.throws(()=>fish.history({...owner,kind:'channel'}))
 assert.throws(()=>fish.history({...owner,platform:123}))
 assert.throws(()=>fish.remember({...owner,kind:'channel'},'x',true))
 assert.throws(()=>fish.remember(owner,'',false))
 assert.deepEqual(fish.history(owner),['共享基线'])
})
function host({ask}={}){
 const dir=mkdtempSync(join(tmpdir(),'fish-memory-host-')),calls=[],factory=[]
 const config={platform:'qq',instance:'bot',owner:'123',self:'555',bili:'99',biliOwner:'42',douyin:true,groups:['66'],write:true,reply:true,requests:3,daily:1}
 const ctx={config,dataDir:()=>dir,
  tool(fn){factory.push(fn)},
  defineTool(s){return {...s,name:s.name.startsWith('aura-tool-')?s.name:'aura-tool-'+s.name,parameters:{type:'object',properties:s.properties??{},required:s.required??[]},async execute(args){try{return await s.execute(args??{})}catch(e){return {ok:false,message:String(e?.message??e)}}}}},
  middleware(fn){ctx.mid=fn},setInterval(fn){ctx.tick=fn},logger:{warn(){}},bilibili:{accounts:()=>['99'],account(uid){assert.equal(uid,'99');return {internal:async(op,{bvid})=>{assert.equal(op,'getVideoInfo');return {bvid}},comments:{create:async x=>{calls.push(x);return {rpid:'12345'}}}}}},ask:async({text})=>{const data=JSON.parse(text);return ask?ask(data):(data.history.join(' ')||'你好')}}
 const fish=install(ctx,config,x=>x)
 const bot=JSON.stringify([config.platform,config.instance,config.self])
 const make=(user='77',priv=false,id='1',authority=priv?5:1,patch={})=>{
  const base={platform:'qq',bot:{id:'bot',selfId:'555'},isDirect:priv,target:{type:priv?'private':'group',id:priv?user:'66',platform:'qq',botId:'bot'},userId:user,messageId:id,authority,channelId:priv?'':'group:66'}
  const raw={...base,...patch}
  const session={...raw,type:raw.target.type}
  return {session,target:session.target,chat:{kind:session.type,chatId:session.type+':'+session.target.id,userId:session.userId},sessionId:'s',images:[],actors:()=>[session.userId]}
 }
 const mounted=w=>{const list=[];for(const f of factory){for(const t of [].concat(f(w)||[]))list.push(t)}return list}
 const call=async(name,args,user='77',priv=false,id='1',authority=priv?5:1,patch={})=>{const t=mounted(make(user,priv,id,authority,patch)).find(x=>x.name==='aura-tool-'+name);if(!t)return {ok:false,message:'工具未挂载'};return t.execute(args??{})}
 const run=async(name,args,user='77',priv=false,id='1',authority=priv?5:1,patch={})=>(await call(name,args,user,priv,id,authority,patch)).message
 return {ctx,fish,run,call,make,mounted,calls,config,bot}
}
test('入口：QQ 主人私聊可共享/读摘要，陌生人、群、越权与错机器人/目标/平台不能读写共享',async()=>{
 const h=host(),owner=(name,args)=>h.run(name,args,'123',true),unmounted='工具未挂载'
 assert.match(await owner('fish_share_summary',{text:'只给主人'}),/已加入/)
 assert.match(await owner('fish_read_summary',{}),/只给主人/)
 assert.equal(h.mounted(h.make('77',true)).length,0)
 assert.equal(await h.run('fish_read_summary',{},'77',true),unmounted)
 assert.equal(await h.run('fish_share_summary',{text:'不许'},'77',true),unmounted)
 assert.equal(await h.run('fish_read_summary',{},'77',false),unmounted)
 assert.equal(await h.run('fish_share_summary',{text:'群内不许'},'77',false),unmounted)
 assert.equal(await h.run('fish_read_summary',{},'77',false,'1',1,{target:{type:'group',id:'67',platform:'qq',botId:'bot'}}),unmounted)
 assert.equal(await h.run('fish_read_summary',{},'123',true,'9',5,{target:{type:'private',id:'1234',platform:'qq',botId:'bot'}}),unmounted)
 assert.equal(await h.run('fish_share_summary',{text:'不许'},'123',true,'9',5,{target:{type:'private',id:'123',platform:'qq',botId:'other'}}),unmounted)
 assert.equal(await h.run('fish_share_summary',{text:'不许'},'123',true,'9',4),unmounted)
 assert.equal(await h.run('fish_share_summary',{text:'不许'},'123',true,'9',5,{bot:{id:'other',selfId:'555'}}),unmounted)
 assert.equal(await h.run('fish_share_summary',{text:'不许'},'123',true,'9',5,{bot:{id:'bot',selfId:'556'}}),unmounted)
 assert.equal(await h.run('fish_share_summary',{text:'不许'},'123',true,'9',5,{platform:'bilibili'}),unmounted)
 assert.match(await owner('fish_read_summary',{}),/只给主人/)
 assert.doesNotMatch(await owner('fish_read_summary',{}),/不许/)
 assert.match(await h.run('fish_request_action',{action:'comment',url:link,text:'群友评论'},'77',false),/^[a-f0-9]{24} /)
 assert.equal(await h.run('fish_read_summary',{},'77',false),unmounted)
})
test('入口：B 站私信主人只带共享摘要，陌生人与其他对象/账号互不串，重放与非法帧不写入',async()=>{
 const seen=[],h=host({ask:data=>{seen.push(data);return data.history.join('|')||'你好'}}),out=[]
 await h.run('fish_share_summary',{text:'共享词'},'123',true)
 h.fish.remember({platform:'qq',bot:h.bot,kind:'private',chat:'123',user:'123',id:'q1'},'QQ本地不共享')
 assert.match(await h.run('fish_read_summary',{},'123',true),/QQ本地不共享/)
 const mid=async(userId,content,msgId,patch={})=>{const session={platform:'bilibili',bot:{selfId:'99'},isDirect:true,target:{type:'private',id:userId},authority:1,userId,messageId:msgId,content,send:async text=>{out.push([userId,text]);return ['1']},...patch};let next=false;await h.ctx.mid(session,()=>{next=true});return {next}}
 await mid('42','主人问','m1')
 await mid('43','陌生人甲','m2')
 await mid('43','陌生人乙','m3')
 await mid('44','另一个陌生人','m4')
 await mid('42','主人问','m1')
 assert.deepEqual(seen.map(x=>x.history),[['共享词'],[],['陌生人甲','你好'],[]])
 assert.deepEqual(out,[['42','共享词'],['43','你好'],['43','陌生人甲|你好'],['44','你好']])
 assert.equal((await mid('45','换机器人','m5',{bot:{selfId:'98'}})).next,true)
 assert.equal((await mid('45','错目标','m6',{target:{type:'private',id:'999'}})).next,false)
 await mid('99','自发','m7')
 assert.equal((await mid('45','群回','m8',{isDirect:false,target:{type:'group',id:'66'}})).next,true)
 assert.equal((await mid('45','其他平台','m9',{platform:'qq'})).next,true)
 await mid('45','无权限','m10',{authority:0})
 await mid('45','   ','m11')
 assert.equal(seen.length,4);assert.deepEqual(out,[['42','共享词'],['43','你好'],['43','陌生人甲|你好'],['44','你好']])
 const me=user=>({platform:'bili',bot:'99',kind:'private',chat:user,user,id:'x'})
 assert.deepEqual(h.fish.history(me('43')),['陌生人甲','你好','陌生人乙','陌生人甲|你好'])
 assert.deepEqual(h.fish.history(me('44')),['另一个陌生人','你好'])
 assert.deepEqual(h.fish.history(me('42')),['主人问','共享词','共享词'])
 const summary=await h.run('fish_read_summary',{},'123',true)
 assert.match(summary,/QQ本地不共享/)
 assert.doesNotMatch(summary,/主人问|陌生人甲|陌生人乙|另一个陌生人/)
})
