import {parseVideo} from './fish.mjs'
function demand(value){if(!value)throw Error('平台数据无法确认')}
export function adapters(ctx){
  const account=uid=>{
    const service=ctx.bilibili
    demand(typeof uid==='string'&&/^[1-9]\d*$/.test(uid)&&service?.accounts?.().includes(uid))
    return service.account(uid)
  }
  const page=(fn,onBlocked)=>ctx.platformAccounts.withPage('抖音',fn,ctx.signal,onBlocked)
  return {
    bili:{
      supports:action=>action==='comment',
      async inspect(id,uid){
        const r=await account(uid).internal('getVideoInfo',{bvid:id})
        const v=r?.data??r
        demand(v?.bvid===id)
        return {id,author:String(v.owner?.mid??''),title:String(v.title??'').slice(0,120)}
      },
      async post({account:uid,action,video,text}){
        demand(action==='comment')
        const receipt=await account(uid).comments.create({bvid:video,text})
        demand(typeof receipt?.rpid==='string'&&/^[1-9]\d*$/.test(receipt.rpid))
        return {confirmed:true,id:receipt.rpid}
      }
    },
    douyin:{
      supports:()=>false,
      search:async topic=>{
        const status=typeof ctx.platformAccounts?.status==='function'?ctx.platformAccounts.status('抖音'):null
        if(status&&['login','verify','restricted'].includes(status.state))throw Error('搜索页需要登录或验证')
        let blocked=null
        const target=`/search/${encodeURIComponent(topic)}`
        const pageState=p=>{
          try{
            const u=new URL(String(p.url()))
            if(u.protocol!='https:'||!['www.douyin.com','douyin.com'].includes(u.hostname))return 'blocked'
            const path=u.pathname.replace(/\/$/,'')
            if(path===target)return 'ok'
            try{if(decodeURIComponent(path)===`/search/${topic}`)return 'ok'}catch{}
            return /^\/search(?:\/|$)/.test(u.pathname)?'mismatch':'blocked'
          }catch{return 'blocked'}
        }
        const here=p=>{
          if(blocked)throw Error('搜索页需要登录或验证')
          const state=pageState(p)
          if(state==='blocked')throw Error('搜索页需要登录或验证')
          if(state!='ok')throw Error('搜索页与本次关键词不一致，已拒绝结果')
        }
        const ids=await page(async p=>{
          await p.goto('https://www.douyin.com/search/'+encodeURIComponent(topic)+'?type=video')
          here(p)
          await p.waitForSelector('a[href*="/video/"]',{timeout:5000})
          here(p)
          const links=await p.evaluate(`Array.from(document.querySelectorAll('a[href*="/video/"]'),a=>a.href).slice(0,30)`)
          here(p)
          const ids=new Set()
          for(const link of links){try{const v=parseVideo(link);if(v.site==='douyin')ids.add(v.id)}catch{}}
          return [...ids]
        },state=>{blocked=state})
        if(blocked)throw Error('搜索页需要登录或验证')
        return ids
      },
      inspect:id=>page(async p=>{
        const url=parseVideo('https://www.douyin.com/video/'+id).url
        await p.goto(url)
        await p.waitForSelector('video',{timeout:5000})
        // 只采样当前详情页唯一正在播放的视频，禁止截取整页或聊天侧栏。
        const sample=await p.evaluate(`(async()=>{
          const here=()=>location.origin+location.pathname.replace(/\\/$/,'')===${JSON.stringify(url)}
          const visible=()=>Array.from(document.querySelectorAll('video')).filter(v=>{const b=v.getBoundingClientRect();return b.width>120&&b.height>100&&document.elementFromPoint(b.left+b.width/2,b.top+b.height/2)===v})
          const [v,extra]=visible();if(!here()||!v||extra)return null
          const src=v.currentSrc;const start=v.currentTime
          await new Promise(r=>setTimeout(r,1100))
          if(!here()||visible()[0]!==v||!src||src!==v.currentSrc||v.currentTime<=start||!v.videoWidth)return null
          const c=document.createElement('canvas'),scale=Math.min(1,640/v.videoWidth,640/v.videoHeight)
          c.width=v.videoWidth*scale;c.height=v.videoHeight*scale
          c.getContext('2d').drawImage(v,0,0,c.width,c.height)
          return {data:c.toDataURL('image/jpeg',0.75).split(',')[1],url:location.href}
        })()`)
        if(!sample)return {id,frames:[],public:false}
        demand(parseVideo(sample.url).url===url&&typeof sample.data==='string'&&sample.data.length<1500000)
        // 登录态可见不代表公开；只有页面明确给出公开访问元数据才允许自动分享。
        const visible=await p.evaluate(`(()=>{if(location.origin+location.pathname.replace(/\\/$/,'')!==${JSON.stringify(url)})return false;return Array.from(document.querySelectorAll('script[type="application/ld+json"]')).some(n=>{try{const x=JSON.parse(n.textContent);return x['@type']==='VideoObject'&&x.url===${JSON.stringify(url)}&&x.isAccessibleForFree===true&&x.isFamilyFriendly===true&&x.conditionsOfAccess==='public'}catch{return false}})})()`)
        return {id,frames:[sample.data],public:visible===true}
      })
    }
  }
}
