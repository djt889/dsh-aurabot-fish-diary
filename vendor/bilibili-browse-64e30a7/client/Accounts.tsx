import React from 'react'
import type { PlatformAccountStatus } from 'aurabot'
import css from './accounts.css'

type Props = {
  go(page: string): void
  toast(message: string, kind?: string): void
  refresh(): void
  uids: string[]
}
type Result = {
  ok: boolean
  message?: string
  ticket?: string
  image?: string
  instance?: string
  phase?: string
  accounts?: PlatformAccountStatus[]
  desktop?: boolean
  browser?: boolean
}
declare const call: (path: string, body?: object) => Promise<Result>
const { useState, useRef, useEffect } = React
const post = async (path: string, body?: object): Promise<Result> => {
  try {
    return await call(path, body)
  } catch (error) {
    return { ok: false, message: String(error) }
  }
}
function BilibiliAccounts({ uids, refresh, toast }: Props) {
  const [requestId, start] = useState('')
  const [image, show] = useState('')
  useEffect(() => {
    if (!requestId) return
    let active = true,
      ticket = ''
    let timer: ReturnType<typeof setTimeout>
    const scan = (action: string) => post('/bilibili/scan', { action, ticket, requestId })
    async function poll() {
      const result = await scan(ticket ? 'status' : 'start')
      ticket ||= result.ticket || ''
      if (!active) {
        if (result.ticket) void scan('cancel')
        return
      }
      if (result.instance) {
        refresh()
        toast('已登录 UID ' + result.instance)
      } else if (!result.ok || !ticket || ['expired', 'failed'].includes(result.phase || '')) {
        toast(result.message || '登录已过期，请重新扫码', 'err')
      } else {
        show(result.image || '')
        timer = setTimeout(poll, 1200)
        return
      }
      start('')
    }
    void poll()
    return () => {
      active = false
      clearTimeout(timer)
      if (ticket) void scan('cancel')
    }
  }, [requestId])
  async function forget(uid: string) {
    if (!window.confirm('退出 B 站账号 ' + uid + '？使用此账号的适配器和插件将需要重新登录。'))
      return
    const result = await post('/bilibili/accounts/forget', { uid })
    if (result.ok) refresh()
    else toast(result.message || '退出失败', 'err')
  }
  return (
    <div>
      {uids.map((uid) => (
        <p key={uid}>
          UID {uid}{' '}
          <ui.Btn small onClick={() => void forget(uid)}>
            退出账号
          </ui.Btn>
        </p>
      ))}
      {requestId ? (
        <div>
          {image ? (
            <img
              src={image}
              style={{ width: '100%', maxWidth: 240, display: 'block' }}
              alt="请用哔哩哔哩客户端扫码"
            />
          ) : (
            <p>正在获取登录状态…</p>
          )}
          <ui.Btn small onClick={() => start('')}>
            取消扫码
          </ui.Btn>
        </div>
      ) : (
        <ui.Btn
          small
          onClick={() => {
            show('')
            start(
              Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
                n.toString(16).padStart(2, '0'),
              ).join(''),
            )
          }}
        >
          扫码添加或更新账号
        </ui.Btn>
      )}
    </div>
  )
}

const path = '/platform-accounts'
const names = {
  unknown: '尚未确认',
  public: '可读公开内容',
  signedIn: '已登录',
  login: '需要登录',
  verify: '需要人工验证',
  restricted: '网络受限',
}
const notes = {
  unknown: '点击检查状态，或在首次浏览时自动检查。',
  public: '网页可访问，尚未确认登录身份。',
  signedIn: '本机的机器人与插件可共用此登录。',
  login: '请在运行 AuraBot 的电脑上登录。',
  verify: '请在宿主机浏览器中完成验证。',
  restricted: '站点限制了当前网络。请稍后检查，扫码无法解除网络限制。',
}

export function PlatformAccountsPanel(props: Props) {
  const { go, toast } = props
  const { Card, Btn } = ui
  const [data, set] = useState<Result | null>(null)
  const [busy, lock] = useState('')
  const revision = useRef(0)
  useEffect(() => {
    let live = true
    const n = revision.current
    const refresh = async () => {
      const result = await post(path)
      if (!live || n !== revision.current) return
      if (result.ok) set(result)
      else toast(result.message || '账号服务不可用', 'err')
    }
    if (!busy) void refresh()
    const timer = !busy ? setInterval(refresh, 4000) : null
    return () => {
      live = false
      if (timer) clearInterval(timer)
    }
  }, [busy])
  async function act(site: string, action: string) {
    if (busy) return
    if (
      action === 'forget' &&
      !window.confirm('清除本机的' + site + '专用登录资料？所有共用此账号的插件都需要重新登录。')
    )
      return
    revision.current++
    lock(site)
    try {
      const result = await post(path, { site, action })
      if (result.accounts) set(result)
      if (!result.ok) toast(result.message || '操作失败', 'err')
      else if (action === 'open') toast('请查看运行 AuraBot 的电脑上的浏览器窗口。', 'ok')
    } finally {
      lock('')
    }
  }
  return (
    <Card
      title="平台账号管理"
      desc="登录资料保存在当前 AuraBot 实例。B 站可添加多个 UID，其他平台各共用一个独立的浏览器资料目录。"
    >
      <style>{css}</style>
      <p className="pa-note">
        网页登录和验证在宿主机桌面完成，验证后可以最小化窗口。无桌面的服务器不建议开启网页浏览。
      </p>
      {data && !data.desktop && (
        <p role="status">未检测到图形桌面，网页浏览不可用。B 站扫码仍可用。</p>
      )}
      {data && !data.browser && (
        <p>
          需要浏览网页时请先{' '}
          <Btn small onClick={() => go('browser')}>
            启用浏览器
          </Btn>
        </p>
      )}
      <div className="pa-grid">
        <div className="pa-item pa-bili">
          <strong>哔哩哔哩</strong>
          <BilibiliAccounts {...props} />
        </div>
        {data?.accounts?.map((row: PlatformAccountStatus) => {
          const { site, state, pending } = row
          const disabled = !!busy || !data.browser || !data.desktop || (row.busy && !pending)
          return (
            <section key={site} className="pa-item">
              <div className="pa-head">
                <strong>{site}</strong>
                <span data-state={state}>
                  {busy === site ? '处理中…' : pending ? '等待本机操作' : names[state]}
                </span>
              </div>
              <p>
                {pending ? '请在宿主机窗口操作，10 分钟内完成验证可继续原任务。' : notes[state]}
              </p>
              {(site === '抖音' || site === '红果短剧') && (
                <p className="pa-warning">需要人机验证，可能每隔几小时再次要求验证。</p>
              )}
              <div className="pa-actions">
                <Btn
                  small
                  kind="primary"
                  disabled={disabled || state === 'restricted'}
                  onClick={() => act(site, 'open')}
                >
                  {pending || (row.windowOpen && state === 'signedIn')
                    ? '查看本机窗口'
                    : '在本机登录'}
                </Btn>
                <Btn small disabled={disabled || !!pending} onClick={() => act(site, 'check')}>
                  检查状态
                </Btn>
                {row.windowOpen ? (
                  <Btn
                    small
                    disabled={!!busy || (row.busy && !pending)}
                    onClick={() => act(site, 'cancel')}
                  >
                    关闭窗口
                  </Btn>
                ) : (
                  <Btn small disabled={!!busy || row.busy} onClick={() => act(site, 'forget')}>
                    清除资料
                  </Btn>
                )}
              </div>
            </section>
          )
        })}
      </div>
    </Card>
  )
}
