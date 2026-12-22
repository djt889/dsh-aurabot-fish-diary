import { PlatformAccountsPanel } from './Accounts'
import React from 'react'
import { subscriptions as sites } from '../src/platforms.js'
import styles from './panel.css'

interface Account {
  platform: string
  selfId: string
}
interface Watched {
  personaName?: string
  topic?: string
  site?: string
  url?: string
  bvid: string
  part: number
  title: string
  author?: string
  at: number
  thought: string
}
interface Share {
  at: number
  target: { type: string; id: string }
  source: string
  video?: { bvid: string; title: string; part?: number }
}
interface State {
  interests: string[]
  history: Watched[]
  shares: Share[]
  pending: { id: string; item: Watched; target: { type: string; id: string } }[]
  shots: { md5: string; title: string; second: number; preview?: boolean }[]
}
declare const call: <T>(
  path: string,
  body?: object,
) => Promise<T & { ok?: boolean; message?: string }>
async function request<T>(path: string, body?: object) {
  const value = await call<T>(path, body)
  if (value.ok === false) throw Error(value.message || '操作失败')
  return value
}
const identity = (a: Account) => JSON.stringify([a.platform, a.selfId])
const date = (at: number) => new Date(at).toLocaleString()
const url = (v: { bvid: string; part?: number; url?: string }) =>
  v.url ||
  'https://www.bilibili.com/video/' +
    encodeURIComponent(v.bvid) +
    (v.part && v.part > 1 ? '?p=' + v.part : '')

type Robot = Account & { key: string; id: string; card: { id: string; name: string } }
type Options = {
  accounts: Account[]
  robots: Robot[]
  managed?: boolean
  accountsEnabled?: boolean
  uids: string[]
  selected: string
  legacyActive: boolean
}
type Settings = Record<string, any>
type Props = {
  running?: boolean
  draftSettings: Settings
  settings: Settings
  setSettings(patch: Settings): void
  go(page: string): void
  toast(message: string, kind?: string): void
}
export default function Panel({
  running = true,
  draftSettings: cfg = {},
  settings = {},
  setSettings,
  go,
  toast,
}: Props) {
  const [options, setOptions] = React.useState<Options>({
    accounts: [],
    robots: [],
    uids: [],
    selected: '',
    legacyActive: false,
  })
  const [state, setState] = React.useState<State | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [revision, refresh] = React.useReducer((v) => v + 1, 0)
  const [site, setSite] = React.useState('B站')
  const [preview, setPreview] = React.useState<{ title: string; url: string }[]>([])
  const [history, setHistory] = React.useState('')
  const key = cfg.robot || options.selected
  const robot = options.robots.find((b) => b.key === key)
  const account = options.accounts.find((a) => identity(a) === history) || robot
  const card = robot?.card
  const uid = cfg.accountUid || (options.uids.length === 1 ? options.uids[0] : '')
  const [expanded, expand] = React.useState(false)
  const open = () => options.managed ? expand(!expanded) : go('ext:platform-accounts')
  const ready =
    !!robot &&
    key === options.selected &&
    !options.legacyActive &&
    (settings.accountUid || '') === (cfg.accountUid || '')
  React.useEffect(() => {
    if (!running) return
    let live = true
    const load = () =>
      request<Options>('/accounts')
        .then((res) => {
          if (live) setOptions(res)
        })
        .catch((err) => {
          if (live) toast(String(err), 'err')
        })
    void load()
    window.addEventListener('focus', load)
    return () => {
      live = false
      window.removeEventListener('focus', load)
    }
  }, [running, revision])
  React.useEffect(() => {
    setState(null)
    if (!account || !running) return
    let live = true
    request<State>('/state', { platform: account.platform, selfId: account.selfId })
      .then((s) => {
        if (live) setState(s)
      })
      .catch((err) => {
        if (live) toast(String(err), 'err')
      })
    return () => {
      live = false
    }
  }, [running, account?.platform, account?.selfId, revision])
  React.useEffect(() => setPreview([]), [site, key, uid])
  async function act(path: string, body: Settings = {}) {
    if (busy || !account) return
    setBusy(true)
    setPreview([])
    try {
      const result = await request<{ opened?: boolean; count?: number; items?: Watched[] }>(path, {
        platform: account.platform,
        selfId: account.selfId,
        robot: key,
        site,
        ...body,
      })
      if (result.opened) toast('请在运行 AuraBot 的电脑上完成登录，随后可最小化窗口。')
      else if (path === '/preview')
        setPreview((result.items || []).map((v) => ({ title: v.title, url: url(v) })))
      else {
        toast(path === '/browse' ? '本轮浏览 ' + (result.count || 0) + ' 条，未推送。' : '已处理')
        refresh()
      }
    } catch (err) {
      toast(String(err), 'err')
    } finally {
      setBusy(false)
    }
  }
  const checks = (field: string, choices: readonly string[], fallback: string[]) => {
    const current = choices.filter((value) => (cfg[field] ?? fallback).includes(value))
    return (
      <div className="surf-checks">
        {choices.map((value) => (
          <label key={value}>
            <input
              type="checkbox"
              checked={current.includes(value)}
              onChange={(e) =>
                setSettings({
                  [field]: e.target.checked
                    ? [...current, value]
                    : current.filter((s) => s !== value),
                })
              }
            />
            {value}
            {(value === '抖音' || value === '红果短剧') && <small>需人机验证</small>}
          </label>
        ))}
      </div>
    )
  }
  const toggle = (field: string, label: string, fallback = false, hint = '') => (
    <ui.Row label={label} hint={hint}>
      <ui.Switch on={cfg[field] ?? fallback} onChange={(v) => setSettings({ [field]: v })} />
    </ui.Row>
  )
  const number = (field: string, label: string, def: number, max: number, min = 0) => (
    <ui.Row label={label}>
      <input
        className="ab-input"
        type="number"
        aria-label={label}
        min={min}
        max={max}
        value={Math.min(max, Math.max(min, cfg[field] ?? def))}
        onChange={(e) =>
          setSettings({ [field]: Math.min(max, Math.max(min, Math.floor(Number(e.target.value)))) })
        }
      />
    </ui.Row>
  )
  const terms = (label: string, values: string[], update: (v: string[]) => void) => (
    <textarea
      className="ab-input"
      rows={3}
      aria-label={label}
      placeholder="每行一个话题、视频名或博主名"
      value={values.join('\n')}
      onChange={(e) =>
        update(
          e.target.value
            .split('\n')
            .slice(0, 50)
            .map((s) => s.slice(0, 80)),
        )
      }
    />
  )
  if (!running) return <ui.Card title="网上冲浪">启用后可选择在线机器人和哔哩哔哩账号。</ui.Card>
  return (
    <div className="ab-grid bilibili-panel">
      <style>{styles}</style>
      <ui.Card title="账号">
        <ui.Row label="冲浪机器人" hint="仅选中的机器人负责浏览和分享。离线时暂停，不会换号代发。">
          <div className="account-actions">
            <ui.Select
              ariaLabel="冲浪机器人"
              value={robot?.key || ''}
              placeholder={options.robots.length ? '请选择在线机器人' : '暂无在线机器人'}
              disabled={!options.robots.length || busy}
              options={options.robots.map((b) => ({
                value: b.key,
                label: b.platform + ' · ' + b.selfId + '（' + b.id + '）',
              }))}
              onChange={(robot) => {
                setSettings({ robot })
                setHistory('')
              }}
            />
            <ui.Btn small disabled={busy} onClick={refresh}>
              刷新
            </ui.Btn>
          </div>
        </ui.Row>
        <ui.Row label="哔哩哔哩账号" hint="使用共享账号。未登录时只读取公开内容。">
          <div className="account-actions">
            {options.uids.length > 0 && (
              <ui.Select
                ariaLabel="哔哩哔哩账号"
                placeholder="请选择账号"
                value={options.uids.includes(uid) ? uid : ''}
                options={options.uids.map((id) => ({ value: id, label: 'UID ' + id }))}
                onChange={(accountUid) => setSettings({ accountUid })}
              />
            )}
            <ui.Btn small onClick={open}>
              {expanded ? '收起共享账号' : '管理平台账号'}
            </ui.Btn>
          </div>
        </ui.Row>
        {options.legacyActive && <p>请先更新或停用旧版哔哩哔哩插件。</p>}
        {!!key && !robot && <p>已选机器人离线，请等待上线或重新选择。</p>}
        {uid && !options.uids.includes(uid) && <p>所选哔哩哔哩账号已离线，请重新登录或选择。</p>}
      </ui.Card>
      {expanded && <PlatformAccountsPanel go={go} toast={toast} refresh={refresh} uids={options.uids} />}
      <ui.Card title="浏览偏好">
        {options.accountsEnabled === false && <p>共享账号服务尚未就绪，请检查框架和插件版本。</p>}
        <ui.Row label="订阅平台" hint="每轮随机选择一个已勾选的平台。全部取消后暂停浏览。抖音和红果短剧可能每隔几小时要求人机验证，默认不选。无桌面环境不建议启用网页浏览。">
          {checks('subscriptions', sites, ['B站'])}
        </ui.Row>
        <ui.Row label="感兴趣的话题" hint="默认话题。留空时由机器人结合人格和近期浏览记录决定。">
          {terms('感兴趣的话题', cfg.interests || [], (interests) => setSettings({ interests }))}
        </ui.Row>
        {card?.id && (
          <ui.Row
            label={'专属话题 · ' + (card.name || card.id)}
            hint="仅对当前人格生效，留空时使用默认话题。"
          >
            {terms('人格专属话题', cfg.personaInterests?.[card.id] || [], (v) =>
              setSettings({ personaInterests: { ...cfg.personaInterests, [card.id]: v } }),
            )}
          </ui.Row>
        )}
        {toggle(
          'autoBrowse',
          '自动浏览',
          true,
          '北京时间每天 11:15 和 16:45 各一次，错过时在 12:00 和 18:00 前补一次。',
        )}
        {number('perRun', '每轮最多浏览几条', 3, 3, 1)}
        {number('minViews', 'B 站最低播放量', 5000, 1000000000)}
        {number('maxAgeDays', 'B 站最大发布天数（0 表示不限）', 60, 3650)}
        {toggle(
          'notifyOwner',
          '登录或验证时私聊主人',
          true,
          '仅自动浏览时提醒绑定的主人。不会在群聊中发送验证请求，同一平台 24 小时最多提醒一次。',
        )}
        {toggle('vision', '提取视频画面', false, 'B 站需 FFmpeg，其他站点只分析可读取的播放画面。')}
        {cfg.vision && (
          <>
            {number('visionFrames', '每个视频截帧数', 2, 6)}
            {number('shotLibrary', '保留视频帧数', 120, 1000)}
          </>
        )}
      </ui.Card>
      <ui.Card title="分享">
        <ui.Row
          label="推送范围"
          hint="默认只发主人私聊。主人可在群里说「订阅网上冲浪到本群」。多群可选每次随机一群或全部推送。"
        >
          <span>由订阅推送中心分发</span>
        </ui.Row>
        {number('shareLimit', '每日分享上限', 3, 100)}
        {toggle('autoContext', '将本会话最近的分享加入上下文', true)}
        {toggle('shareHistory', '允许日记等插件读取浏览记录和视频帧')}
      </ui.Card>
      <ui.Card
        title="试读"
        desc="使用已保存的设置。两种操作都不推送、不占自动次数。「浏览一轮」会按订阅平台调用模型并写入历史。"
      >
        <div className="account-actions">
          <ui.Select
            ariaLabel="试读平台"
            value={site}
            disabled={busy}
            options={sites.map((s) => ({ value: s, label: s }))}
            onChange={setSite}
          />

          <ui.Btn small disabled={busy || !ready} onClick={() => act('/preview')}>
            试读公开内容
          </ui.Btn>
          <ui.Btn small disabled={busy || !ready} onClick={() => act('/browse')}>
            浏览一轮
          </ui.Btn>
        </div>
        {!ready && <p>请先选择在线机器人并保存账号设置。</p>}
        {preview.map((item) => (
          <p key={item.url}>
            <a href={item.url} target="_blank" rel="noreferrer">
              {item.title}
            </a>
          </p>
        ))}
      </ui.Card>
      {options.accounts.length > 1 && (
        <ui.Card title="历史记录">
          <ui.Row label="查看账号" hint="只切换下方的记录，不改变冲浪机器人。">
            <ui.Select
              ariaLabel="查看记录"
              value={account ? identity(account) : ''}
              options={options.accounts.map((a) => ({
                value: identity(a),
                label: a.platform + ' · ' + a.selfId,
              }))}
              onChange={setHistory}
            />
          </ui.Row>
        </ui.Card>
      )}
      {state && (
        <>
          <ui.Card title="分享记录">
            {state.shares.length
              ? state.shares.map((s, i) => (
                  <details key={s.at + '/' + i}>
                    <summary>
                      {date(s.at)} · {s.video?.title || s.source.split('\n')[0]} · {s.target.type}/
                      {s.target.id}
                    </summary>
                    <pre>{s.source}</pre>
                    {s.video && (
                      <a href={url(s.video)} target="_blank" rel="noreferrer">
                        打开来源
                      </a>
                    )}
                  </details>
                ))
              : '还没有分享记录'}
          </ui.Card>
          <ui.Card title="最近浏览">
            {state.history.length
              ? state.history.slice(0, 50).map((v) => (
                  <ui.Row
                    key={v.bvid + '/' + v.part}
                    label={v.title}
                    hint={[date(v.at), v.personaName, v.topic, v.author, v.thought]
                      .filter(Boolean)
                      .join(' · ')}
                  >
                    <a href={url(v)} target="_blank" rel="noreferrer">
                      {v.site || v.bvid}
                    </a>
                  </ui.Row>
                ))
              : '还没有浏览记录'}
          </ui.Card>
          {state.pending.length > 0 && (
            <ui.Card title="升级前待批分享">
              {state.pending.length
                ? state.pending.map((p) => (
                    <ui.Row
                      key={p.id}
                      label={p.item.title}
                      hint={p.target.type + '/' + p.target.id}
                    >
                      <ui.Btn
                        small
                        disabled={busy}
                        onClick={() => act('/decide', { id: p.id, accept: true })}
                      >
                        同意发送
                      </ui.Btn>
                      <ui.Btn
                        small
                        disabled={busy}
                        onClick={() => act('/decide', { id: p.id, accept: false })}
                      >
                        跳过
                      </ui.Btn>
                    </ui.Row>
                  ))
                : '暂无待批分享'}
            </ui.Card>
          )}
          {state.shots.length > 0 && (
            <ui.Card title="视频帧">
              {state.shots.map((s) => (
                <ui.Row key={s.md5} label={s.title}>
                  {s.preview ? '进度条预览帧' : '视频截帧'} · {s.second} 秒
                </ui.Row>
              ))}
            </ui.Card>
          )}
        </>
      )}
    </div>
  )
}
