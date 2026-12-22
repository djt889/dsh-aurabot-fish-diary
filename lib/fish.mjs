import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
function requireThat(ok, reason='权限不足'){if(!ok) throw Error(reason)}
function string(x,max=160){requireThat(typeof x==='string'&&x.trim()&&x.length<=max&&!/[\u0000-\u001f]/.test(x),'字段无效');return x.trim()}
const key=(...args)=>createHash('sha256').update(JSON.stringify(args)).digest('hex')
const has=(rows,tuple)=>Array.isArray(rows)&&rows.some(r=>JSON.stringify(r)===JSON.stringify(tuple))
const receipted=r=>Array.isArray(r?.receipts)&&r.receipts.length>0&&r.receipts.every(x=>Array.isArray(x?.ids)&&x.ids.length>0&&x.ids.every(id=>typeof id==='string'&&id.trim()!=''))
function day(){return new Date(Date.now()+8*3600000).toISOString().slice(0,10)}
export function parseVideo(raw){
 const s=string(raw,2048);requireThat(!/\s|\\|@/.test(s)&&!s.slice(8).includes('://'),'请提供一条视频长链接')
 const u=new URL(s);requireThat(u.protocol==='https:'&&!u.username&&!u.password&&!u.port,'仅支持 HTTPS 视频链接')
 const site=['www.bilibili.com','m.bilibili.com','bilibili.com'].includes(u.hostname)?'bili':['www.douyin.com','douyin.com'].includes(u.hostname)?'douyin':null
 const id=site&&u.pathname.match(site==='bili'?/^\/video\/(BV[a-zA-Z0-9]{10})\/?$/:/^\/video\/(\d{5,24})\/?$/)?.[1]
 requireThat(id,'需要 B 站或抖音视频长链接');return {site,id,url:`https://www.${site==='bili'?'bilibili':'douyin'}.com/video/${id}`}
}
export function createFish({file,cfg,platforms,understand,talk,publish}){
 const db=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{history:{},jobs:{},inbox:{},diary:[],scores:{},seen:{}}
 function save(){mkdirSync(dirname(file),{recursive:true});const tmp=file+'.'+randomUUID();writeFileSync(tmp,JSON.stringify(db),{flag:'wx',mode:0o600,flush:true});renameSync(tmp,file)}
 const owner=s=>s.kind==='private'&&has(cfg.owners,[s.platform,s.bot,s.user])
 function scope(s){requireThat(['private','group'].includes(s.kind));return key(...[s.platform,s.bot,s.kind,s.chat,s.user].map(x=>string(x)))}
 const shared=()=>key('owner',cfg.owners)
 function history(s){return [...(db.history[scope(s)]||[]),...(owner(s)?db.history[shared()]||[]:[])]}
 function remember(s,text,share=false){const local=scope(s);requireThat(!share||owner(s));const k=share?shared():local;db.history[k]=[...(db.history[k]||[]),string(text,2000)].slice(-40);save()}
 function permission(s){scope(s);requireThat(s.platform==='qq'&&(owner(s)||(s.kind==='group'&&has(cfg.groups,[s.platform,s.bot,s.chat]))),'仅允许主人私聊或已授权群')}
 function adapter(site){requireThat(['bili','douyin'].includes(site)&&platforms[site],'平台暂未接入');string(cfg.accounts[site]);return platforms[site]}
 async function watch(raw){const v=parseVideo(raw),a=adapter(v.site),video=await a.inspect(v.id,cfg.accounts[v.site]);requireThat(video.id===v.id,'视频不匹配');const visual=!!(video.frames?.length&&understand);const summary=visual?await understand(video):video.subtitle||(video.title?'仅取得标题，未看到画面：'+video.title:'未获得画面或字幕');return {...v,visual,summary,public:video.public===true}}
 function request(source,action,raw,text=''){
  permission(source);const v=parseVideo(raw);requireThat(['comment','follow','coin','like','favorite'].includes(action)&&(action!=='coin'||v.site==='bili'),'该平台不支持此动作');if(action==='comment')text=string(text,200);else text=''
  const id=key(scope(source),string(source.id),action).slice(0,24),account=string(cfg.accounts[v.site]);const old=db.jobs[id]
  if(old){requireThat(old.url===v.url&&old.text===text&&old.account===account,'原请求已变化');return structuredClone(old)}
  const reviewer=cfg.owners.find(([p,b])=>p==='qq'&&b===source.bot)?.[2];requireThat(reviewer,'尚未绑定主人')
  const limit=cfg.requests??30;requireThat(Object.values(db.jobs).filter(j=>j.created===day()&&scope(j.source)===scope(source)).length<limit,'今日申请已达上限')
  const row={key:id,created:day(),reviewer,source:structuredClone(source),...v,account,action,text,state:'pending',expires:Date.now()+600000};db.jobs[id]=row;save();return structuredClone(row)
 }
 function admin(s){return owner(s)&&s.platform==='qq'&&(!cfg.checkOwner||cfg.checkOwner(s))}
 function canReview(s,j){return admin(s)&&j?.source.bot===s.bot&&(!j.reviewer||j.reviewer===s.user)}
 function pending(s){requireThat(admin(s));return structuredClone(Object.values(db.jobs).filter(j=>canReview(s,j)&&j.state==='pending'&&j.expires>Date.now()))}
 function status(s,id){const j=db.jobs[id];requireThat(j&&(canReview(s,j)||scope(j.source)===scope(s)));return {...structuredClone(j),state:j.state==='pending'&&j.expires<=Date.now()?'expired':j.state}}
 function reject(s,id){const j=db.jobs[id];requireThat(canReview(s,j)&&status(s,id).state==='pending');j.state='rejected';save();return structuredClone(j)}
 function reserve(slot){db.slots??={};if(db.slots[slot]===day())return false;db.slots[slot]=day();save();return true}
 async function approve(s,id){
  const j=db.jobs[id];function check(){requireThat(canReview(s,j)&&j?.state==='pending'&&j.expires>Date.now()&&cfg.write===true,'无权执行或任务已失效');permission(j.source);requireThat(cfg.accounts[j.site]===j.account,'账号已变化')}
  check();const a=adapter(j.site);requireThat(typeof a.post==='function'&&(!a.supports||a.supports(j.action)),'操作暂未接入');const video=await a.inspect(j.id,j.account);check();requireThat(video.id===j.id,'视频不匹配');const target=j.action==='follow'?string(video.author):j.id
  const token=key(j.site,j.account,j.action,target,j.text);const used=Object.values(db.jobs).filter(x=>['running','unknown','done'].includes(x.state));requireThat(!used.some(x=>x.token===token),'已执行或待核对')
  requireThat(used.filter(x=>x.day===day()&&x.site===j.site&&x.account===j.account).length<(cfg.daily??10),'今日互动已达上限')
  if(j.action==='coin')requireThat(used.filter(x=>x.action==='coin'&&x.day===day()&&x.account===j.account).length<Number(cfg.coins||0),'今日投币额度不足')
  Object.assign(j,{state:'running',token,day:day(),target});save()
  try{const r=await a.post({account:j.account,action:j.action,video:j.id,target,text:j.text,amount:j.action==='coin'?1:undefined});requireThat(r?.confirmed===true);j.receipt=string(r.id);j.state='done'}catch{j.state='unknown'}save();return structuredClone(j)
 }
 async function inbox(s,text,route){
  const k=key(scope(s),string(s.id)),a=adapter(s.platform),valid=()=>cfg.reply===true&&s.bot===cfg.accounts[s.platform]&&s.kind==='private'&&s.user!==s.bot
  requireThat(valid()&&talk&&(route||a.reply));if(db.inbox[k])return db.inbox[k];db.inbox[k]='processing';save()
  try{const answer=string(await talk({history:history(s),text:string(text,2000)}),1000);requireThat(valid());const r=await (route||a.reply)({account:s.bot,to:s.user,thread:s.chat,text:answer});requireThat(r?.confirmed===true);db.inbox[k]='done';remember(s,text);remember(s,answer)}catch{db.inbox[k]='unknown';save()}return db.inbox[k]
 }
 async function explore(site){
  requireThat(cfg.auto===true);const a=adapter(site),account=cfg.accounts[site],topics=cfg.topics.filter(Boolean);requireThat(topics.length&&a.search,'未配置公开兴趣或搜索服务');const topic=string(topics[db.diary.length%topics.length]);const ids=await a.search(topic,account)
  for(const id of ids.slice(0,3)){
   const raw=`https://www.${site==='bili'?'bilibili':'douyin'}.com/video/${id}`,v=parseVideo(raw),k=key(site,account,v.id);if(db.seen[k])continue
   requireThat(cfg.auto===true&&account===cfg.accounts[site]);const result=await watch(raw);if(!result.public||!result.visual||!result.summary?.includes(topic)||db.seen[k])continue
   requireThat(cfg.auto===true&&account===cfg.accounts[site]);const row={day:day(),site,account,topic,url:v.url,summary:string(result.summary,1000),status:'recorded'};db.diary.push(row);db.scores[topic]=(Object.hasOwn(db.scores,topic)?db.scores[topic]:0)+1;db.seen[k]=true;save()
   // publish 返回 undefined 表示发出前分享条件不满足，保持 recorded；其余非明确成功记 unconfirmed，均不自动重试。
    if(publish&&cfg.share!==false){try{const r=await publish({site,account,key:k,url:v.url,summary:row.summary});if(r!==undefined){if(r?.ok===true&&receipted(r)){row.status='sent';row.receipts=r.receipts}else row.status='unconfirmed'}}catch{row.status='unconfirmed'}save()}
   return {...row}
  }
 }
 return {history,remember,watch,request,pending,status,reject,reserve,approve,inbox,explore,diary:()=>structuredClone(db.diary.filter(r=>r.account===cfg.accounts[r.site])),interests:()=>({...db.scores})}
}
