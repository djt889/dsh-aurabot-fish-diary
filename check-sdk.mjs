/**
 * W13 更新：真实 SDK 入口冒烟（离线）。
 * 与 v0.1 版的差异：工具面改为 v1 的 20 个工具（不再要求旧 9 个名字）；auth 改由
 * lib/entry.mjs 的 install 迁移到 createApp + tools.register，因此不再要求旧 middleware；
 * ctx.tool 工厂返回的工具名不带 aura-tool- 前缀（由宿主统一加）；定时器仍须挂上。
 */
import {registerHooks,createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {resolve,join} from 'node:path'
import {mkdtempSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
const dir=mkdtempSync(join(tmpdir(),'fish-sdk-'))
process.env.AURABOT_DATA_DIR=join(dir,'aurabot');process.env.DSH_HOME=join(dir,'dsh')
globalThis.fetch=()=>{throw Error('离线验收禁止联网')}
const fallbackRoot='../../dsh-home/profiles/dafeiyu/node_modules/dsh-aurabot-qq'
const localRoot=resolve(fallbackRoot)
const root=resolve(process.argv[2]||process.env.AURABOT_SDK_ROOT||(existsSync(localRoot)?localRoot:fallbackRoot))
const require=createRequire(join(root,'package.json'))
const sdk=join(root,'lib/packages/sdk/index.js')
const url=pathToFileURL(existsSync(sdk)?sdk:require.resolve('aurabot')).href
registerHooks({resolve(name,context,next){return name==='aurabot'?{url,shortCircuit:true}:next(name,context)}})
const mod=await import('./index.mjs')
assert.equal(mod.name,'鱼游记');assert(mod.config)
const expected=['fish_view_video','fish_search_video','fish_preview_video','fish_check_progress','fish_read_diary','fish_request_action','fish_list_pending','fish_approve_request','fish_reject_request','fish_read_summary','fish_share_summary','fish_manage_account','fish_browse_now','fish_search_bili','fish_search_douyin','fish_migrate_status','fish_migrate_dryrun','fish_migrate_apply','fish_migrate_rollback','fish_search_comments']
assert.deepEqual(mod.toolNames,expected)
const initial=typeof mod.config==='function'?mod.config({}):{}
for(const k of ['auto','share','reply','autoBrowse','autoShare','dmAutoReply','dmAutoSendVideo'])assert.notEqual(initial[k],true)
const {defineTool}=await import(pathToFileURL(join(root,'lib/src/tools/index.js')))
let tick,commands=0,declared=null,factory=null
const ctx={config:initial,dataDir:()=>dir,defineTool,
 command(){commands++;return {description(){return this},authority(){return this},action(){}}},
 tool(fn,names){factory=fn;declared=names},
 setInterval(fn){tick=fn},logger:{warn(){}},ask:async()=>'你好'}
await mod.apply(ctx,initial)
// 工具注册在微任务里进行（runtime.start 不阻塞 apply）
for(let i=0;i<20&&!factory;i++)await new Promise(r=>setImmediate(r))
assert.equal(commands,0);assert.equal(typeof factory,'function');assert.equal(typeof tick,'function')
assert.deepEqual(declared,expected)
const who=(user='123',priv=true,authority=priv?5:1)=>{const session={platform:'qq',bot:{id:'bot',selfId:'555'},type:priv?'private':'group',isDirect:priv,target:priv?{type:'private',id:user,platform:'qq',botId:'bot'}:{type:'group',id:'66',platform:'qq',botId:'bot'},userId:user,messageId:'1',authority,channelId:priv?'':'group:66'};return {session,target:session.target,chat:{kind:session.type,chatId:session.type+':'+session.target.id,userId:user},sessionId:'s',images:[],actors:()=>[user]}}
assert.equal(factory(who()).length,0)
Object.assign(ctx.config,{instance:'bot',self:'555',owner:'123',groups:['66'],douyin:true})
const own=factory(who()),grp=factory(who('77',false))
assert.deepEqual(own.map(t=>t.name).sort(),expected.map(n=>n).sort())
assert.deepEqual(grp.map(t=>t.name).sort(),['fish_view_video','fish_search_video','fish_check_progress','fish_read_diary','fish_request_action'].sort())
for(const t of own){
 assert(typeof t.description==='string'&&t.description.length>0)
 assert(typeof t.execute==='function')
}
const summary=own.find(t=>t.name==='fish_read_summary')
const result=await summary.execute({})
assert.deepEqual(result,{ok:true,message:'暂无摘要。'})
assert.equal(factory(who('88')).length,0)
await tick()
assert.equal(factory(who('88')).length,0,'陌生人仍然拿不到任何工具')
console.log('真实 SDK 入口加载、配置默认、20 工具注册、口令零注册、群内 5 公开工具与未绑定拒绝通过')
const {createBilibiliService}=await import(pathToFileURL(join(root,'lib/packages/modules/bilibili/service.js')))
const service=createBilibiliService({...ctx,signal:new AbortController().signal},join(dir,'empty-accounts'))
assert.deepEqual(service.accounts(),[])
const a=service.account('123');assert.equal(typeof a.internal,'function');assert.equal(typeof a.comments.create,'function')
await assert.rejects(a.internal('getVideoInfo',{bvid:'BV1234567890'}),/扫码|登录/)
console.log('真实 B 站服务空账号拒绝、评论接口存在性通过')
