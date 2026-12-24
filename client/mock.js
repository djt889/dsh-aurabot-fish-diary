/**
 * 鱼游记 · 主人面板离线演示数据（归属：panel，W14）。
 * 纯假数据：与 tests/panel-fixtures/state.json 完全一致（测试断言两者深度相等）。
 * 仅在直接以 file:// 打开 index.html、没有宿主注入 __FISH_BOOT__ 时作为演示使用。
 */
globalThis.__FISH_MOCK__ = {
  "ok": true,
  "generatedAt": 1797667200000,
  "app": {
    "name": "鱼游记",
    "version": "0.1.0",
    "license": "CC-BY-NC-SA-4.0",
    "upstream": "shangxueink/dsh-aurabot-qq-market-dev-plugins@64e30a7"
  },
  "viewer": {
    "role": "owner",
    "via": "panel",
    "panel": true,
    "canApprove": true
  },
  "pages": [
    {
      "id": "overview",
      "title": "总览"
    },
    {
      "id": "accounts",
      "title": "账号管理"
    },
    {
      "id": "interests",
      "title": "兴趣作息"
    },
    {
      "id": "dm",
      "title": "私信与跨平台聊天"
    },
    {
      "id": "understand",
      "title": "视频理解与模型设置"
    },
    {
      "id": "shares",
      "title": "分享与推送"
    },
    {
      "id": "social",
      "title": "关注收藏"
    },
    {
      "id": "journal",
      "title": "冲浪日记与记忆"
    },
    {
      "id": "permissions",
      "title": "权限管理"
    },
    {
      "id": "diagnostics",
      "title": "操作记录与故障诊断"
    }
  ],
  "warnings": [],
  "overview": {
    "title": "总览",
    "summary": [
      {
        "key": "pendingJobs",
        "label": "待审批申请",
        "value": 1,
        "page": "shares"
      },
      {
        "key": "pendingShares",
        "label": "待确认分享",
        "value": 2,
        "page": "shares"
      },
      {
        "key": "diaryTotal",
        "label": "冲浪日记",
        "value": 3,
        "page": "journal"
      },
      {
        "key": "diaryToday",
        "label": "今日新日记",
        "value": 1,
        "page": "journal"
      },
      {
        "key": "pausedSites",
        "label": "风控暂停平台",
        "value": 1,
        "page": "diagnostics"
      },
      {
        "key": "pendingReminders",
        "label": "待送达提醒",
        "value": 0,
        "page": "diagnostics"
      }
    ],
    "health": [
      {
        "site": "bili",
        "label": "B 站",
        "state": "ok",
        "stateText": "正常",
        "tone": "ok",
        "paused": false,
        "uid": "12***89"
      },
      {
        "site": "douyin",
        "label": "抖音",
        "state": "blocked",
        "stateText": "风控暂停",
        "tone": "warn",
        "paused": true,
        "uid": "dy***01"
      },
      {
        "site": "qq",
        "label": "QQ 机器人",
        "state": "ok",
        "stateText": "已绑定机器人",
        "tone": "ok",
        "paused": false,
        "uid": "10***01"
      }
    ],
    "pausedSites": [
      "抖音"
    ],
    "switches": [
      {
        "key": "write",
        "label": "大肥鱼能不能动你的号",
        "on": false,
        "hint": "关＝只看不留痕迹；开了才允许点赞、评论这类操作"
      },
      {
        "key": "autoBrowse",
        "label": "自己去刷视频",
        "on": true,
        "hint": "默认关"
      },
      {
        "key": "autoShare",
        "label": "分享草稿送主人确认",
        "on": true,
        "hint": "只是送审，不自动群发"
      },
      {
        "key": "dmAutoReply",
        "label": "私信自动回复",
        "on": false,
        "hint": "默认关；只对显式绑定的主人账号"
      },
      {
        "key": "fallbackEnabled",
        "label": "写操作失败降级话术",
        "on": true,
        "hint": "默认开；话术模板在配置里改"
      }
    ],
    "capabilities": [
      {
        "site": "bili",
        "siteLabel": "B 站",
        "action": "like",
        "label": "可用",
        "supported": true,
        "reason": "",
        "lastFailureAt": 0
      },
      {
        "site": "bili",
        "siteLabel": "B 站",
        "action": "comment",
        "label": "未通过/平台不支持",
        "supported": false,
        "reason": "WRITE_DISABLED",
        "lastFailureAt": 1797660000000
      },
      {
        "site": "douyin",
        "siteLabel": "抖音",
        "action": "like",
        "label": "未通过/平台不支持",
        "supported": false,
        "reason": "BLOCKED",
        "lastFailureAt": 1797650000000
      }
    ],
    "capabilitySummary": {
      "total": 3,
      "available": 1,
      "unavailable": 2
    },
    "alerts": [
      {
        "level": "warn",
        "text": "notify.view：提醒待送达 0 条"
      }
    ]
  },
  "accounts": {
    "title": "账号管理",
    "items": [
      {
        "site": "bili",
        "state": "ok",
        "stateText": "正常",
        "tone": "ok",
        "uid": "12***89",
        "nickname": "小鱼的测试号",
        "updatedAt": 1797667000000,
        "available": true,
        "message": "",
        "label": "B 站",
        "paused": false,
        "selected": "12***89"
      },
      {
        "site": "douyin",
        "state": "blocked",
        "stateText": "风控暂停",
        "tone": "warn",
        "uid": "dy***01",
        "nickname": "",
        "updatedAt": 1797666000000,
        "available": true,
        "message": "需要人工验证",
        "label": "抖音",
        "paused": true,
        "selected": ""
      }
    ],
    "qq": {
      "platform": "qq",
      "instance": "in***01",
      "self": "10***01",
      "owner": "10***00",
      "bound": true
    },
    "config": [
      {
        "key": "accountUid",
        "label": "用哪个 B 站号（留空 = 自动用登录的那个）",
        "kind": "text",
        "value": "12***89"
      },
      {
        "key": "douyinUid",
        "label": "用哪个抖音号（留空 = 自动用登录的那个）",
        "kind": "text",
        "value": ""
      },
      {
        "key": "browserEnabled",
        "label": "用本机浏览器看抖音",
        "kind": "flag",
        "value": false
      },
      {
        "key": "profileRoot",
        "label": "浏览器资料存在哪",
        "kind": "text",
        "value": "[已配置]"
      },
      {
        "key": "platform",
        "label": "聊天平台",
        "kind": "text",
        "value": "qq"
      },
      {
        "key": "instance",
        "label": "用哪个 QQ 机器人",
        "kind": "text",
        "value": "in***01"
      },
      {
        "key": "owner",
        "label": "主人的 QQ 号",
        "kind": "text",
        "value": "10***00"
      }
    ],
    "loginHint": "B 站和抖音都在这里扫码登录：点卡片上的「扫码登录」，用手机 App 扫弹出的二维码。「检查登录状态」会真去平台问一次。登录信息留在本机浏览器里，鱼游记不保存任何登录凭据。"
  },
  "interests": {
    "title": "兴趣作息",
    "topics": [
      "猫",
      "手工",
      "冷知识"
    ],
    "sources": {
      "temporary": [
        "猫"
      ],
      "persona": [
        "手工"
      ],
      "owner": [
        "冷知识"
      ],
      "base": [
        "猫",
        "手工"
      ],
      "learned": [
        "冷知识"
      ]
    },
    "explorePercent": 20,
    "explorePool": [
      "天文",
      "园艺"
    ],
    "scores": [
      {
        "topic": "手工",
        "score": 0.8125
      },
      {
        "topic": "猫",
        "score": 0.5
      },
      {
        "topic": "冷知识",
        "score": 0.25
      }
    ],
    "plan": {
      "windows": [
        {
          "id": "morning",
          "name": "morning",
          "label": "上午窗口",
          "startAt": 1797653700000,
          "endAt": 1797656400000,
          "sites": [
            {
              "site": "bili",
              "label": "B 站",
              "windowId": "morning",
              "claimed": true,
              "state": ""
            },
            {
              "site": "douyin",
              "label": "抖音",
              "windowId": "morning",
              "claimed": false,
              "state": ""
            }
          ]
        },
        {
          "id": "evening",
          "name": "evening",
          "label": "下午窗口",
          "startAt": 1797679500000,
          "endAt": 1797682200000,
          "sites": [
            {
              "site": "bili",
              "label": "B 站",
              "windowId": "evening",
              "claimed": false,
              "state": ""
            },
            {
              "site": "douyin",
              "label": "抖音",
              "windowId": "evening",
              "claimed": false,
              "state": ""
            }
          ]
        }
      ],
      "nextAt": 1797679500000,
      "nextLabel": "下午窗口",
      "quiet": {
        "start": "23:00",
        "end": "08:00",
        "active": false
      },
      "autoBrowse": true
    },
    "config": [
      {
        "key": "autoBrowse",
        "label": "自己去刷视频（B 站 + 抖音）",
        "kind": "flag",
        "value": true
      },
      {
        "key": "windowMorning",
        "label": "上午浏览窗口开始（HH:MM，北京时间）",
        "kind": "text",
        "value": "11:15"
      },
      {
        "key": "windowEvening",
        "label": "下午浏览窗口开始（HH:MM，北京时间）",
        "kind": "text",
        "value": "16:45"
      },
      {
        "key": "windowGraceMinutes",
        "label": "错过开始后仍可补跑的分钟数",
        "kind": "number",
        "value": 45
      },
      {
        "key": "quietStart",
        "label": "免打扰开始（HH:MM）",
        "kind": "text",
        "value": "23:00"
      },
      {
        "key": "quietEnd",
        "label": "免打扰结束（HH:MM）",
        "kind": "text",
        "value": "08:00"
      },
      {
        "key": "interests",
        "label": "公开兴趣种子（不填私人信息）",
        "kind": "list",
        "value": [
          "猫",
          "手工",
          "冷知识"
        ]
      },
      {
        "key": "explorePercent",
        "label": "探索新话题的候选占比（0-100）",
        "kind": "number",
        "value": 20
      },
      {
        "key": "perRun",
        "label": "每轮自主浏览最多看几个视频（1-3）",
        "kind": "number",
        "value": 3
      },
      {
        "key": "subscriptions",
        "label": "自主浏览平台（仅支持 B站、抖音）",
        "kind": "list",
        "value": [
          "B站",
          "抖音"
        ]
      },
      {
        "key": "minViews",
        "label": "B 站候选最低播放量",
        "kind": "number",
        "value": 5000
      },
      {
        "key": "maxAgeDays",
        "label": "候选最大发布天数",
        "kind": "number",
        "value": 60
      }
    ]
  },
  "dm": {
    "title": "私信与跨平台聊天",
    "switches": [
      {
        "key": "dmAutoReply",
        "label": "替你回 B 站 / 抖音私信（只回你允许过的人）",
        "on": false
      },
      {
        "key": "dmAutoSendVideo",
        "label": "私信里看你发来的视频，再聊聊感想",
        "on": false
      },
      {
        "key": "fallbackEnabled",
        "label": "做不到时在原来的聊天里说一声，再告诉你",
        "on": true
      },
      {
        "key": "notifyOwnerOnBlock",
        "label": "号掉线、要验证码、被平台限制时私聊告诉你",
        "on": true
      },
      {
        "key": "reply",
        "label": "旧键：自动回复（W13 切换后由上面的新键接管）",
        "on": false
      }
    ],
    "fallback": {
      "enabled": true,
      "templateCount": 2,
      "templates": [
        "这条我暂时做不到，原链接给你：{url}",
        "平台不让我做这个，等主人来看看"
      ],
      "note": "降级时不会重试、不绕过验证码；在原会话由大肥鱼发一句说明，附原链接和本想写的内容，并通知主人。"
    },
    "channels": [
      {
        "site": "bili",
        "label": "B 站私信",
        "stateText": "用面板里登录的 B 站号收发"
      },
      {
        "site": "douyin",
        "label": "抖音私信",
        "stateText": "用本机浏览器里登录的抖音号收发"
      }
    ],
    "recent": [
      {
        "at": 1797667100000,
        "event": "fallback.sent",
        "code": "",
        "action": "comment",
        "summary": "写操作未能完成，已在原会话降级说明并通知主人"
      },
      {
        "at": 1797667000000,
        "event": "notify.blocked",
        "code": "BLOCKED",
        "action": "",
        "summary": "平台阻断（登录/验证/风控），已按冷却提醒主人"
      }
    ],
    "recentUnavailable": false,
    "config": [
      {
        "key": "dmAutoReply",
        "label": "允许在平台私信里自动回复",
        "kind": "flag",
        "value": false
      },
      {
        "key": "dmAutoSendVideo",
        "label": "私信里看你发来的视频，再聊聊感想",
        "kind": "flag",
        "value": false
      },
      {
        "key": "fallbackEnabled",
        "label": "写操作做不到时降级说明（默认开）",
        "kind": "flag",
        "value": true
      },
      {
        "key": "notifyOwnerOnBlock",
        "label": "号掉线、要验证码、被平台限制时私聊告诉你",
        "kind": "flag",
        "value": true
      },
      {
        "key": "notifyCooldownHours",
        "label": "同一站点同一状态的提醒冷却小时数",
        "kind": "number",
        "value": 24
      }
    ],
    "note": "本页不显示私信原文；只展示开关与脱敏后的入站/降级事件。"
  },
  "understand": {
    "title": "视频理解与模型设置",
    "depth": "normal",
    "modelNote": "看视频用的是 AuraBot 当前的模型，想换模型去 AuraBot 设置里换。",
    "models": [
      {
        "key": "chat",
        "label": "理解 / 总结模型",
        "value": "跟大肥鱼平时用的模型一样"
      },
      {
        "key": "vision",
        "label": "截图看画面",
        "value": "关闭（默认关）"
      },
      {
        "key": "asr",
        "label": "听视频里说了什么",
        "value": "用 AuraBot 的语音识别；没配置时会直说听不了"
      }
    ],
    "depths": [
      {
        "id": "fast",
        "label": "fast",
        "desc": "标题 / 简介 / 数据"
      },
      {
        "id": "normal",
        "label": "normal",
        "desc": "加字幕或评论"
      },
      {
        "id": "deep",
        "label": "deep",
        "desc": "加画面帧 / 关键段"
      }
    ],
    "frames": [
      {
        "id": "f-001",
        "site": "bili",
        "title": "小鱼的测试视频：手作猫窝",
        "second": 12,
        "createdAt": 1797660000000,
        "invalid": false
      }
    ],
    "framesNote": "帧库只保存公开视频的截帧元数据；超过上限按最旧未引用优先清理。",
    "config": [
      {
        "key": "understandDepth",
        "label": "默认理解档位：fast / normal / deep",
        "kind": "text",
        "value": "normal"
      },
      {
        "key": "vision",
        "label": "允许为视频理解抽取画面帧（视觉模型）",
        "kind": "flag",
        "value": false
      },
      {
        "key": "visionFrames",
        "label": "短视频至少截几帧（1-6，长视频按时长自动多截）",
        "kind": "number",
        "value": 2
      },
      {
        "key": "shotLibrary",
        "label": "保留的帧文件上限",
        "kind": "number",
        "value": 120
      }
    ]
  },
  "shares": {
    "title": "分享与推送",
    "pending": [
      {
        "id": "sh-001",
        "state": "pending-owner",
        "stateText": "待主人确认",
        "site": "bili",
        "siteLabel": "B 站",
        "title": "小鱼的测试视频：手作猫窝",
        "author": "测试作者甲",
        "url": "https://example.test/video/BV1TEST0001",
        "reason": "手工话题很合适",
        "confirmed": false,
        "createdAt": 1797667200000,
        "updatedAt": 1797667200000,
        "deliveries": []
      },
      {
        "id": "sh-002",
        "state": "pending-owner",
        "stateText": "待主人确认",
        "site": "douyin",
        "siteLabel": "抖音",
        "title": "<img src=x onerror=alert(1)> 测试标题",
        "author": "测试作者乙",
        "url": "javascript:alert(1)",
        "reason": "测试恶意文本只当文字显示",
        "confirmed": false,
        "createdAt": 1797667100000,
        "updatedAt": 1797667100000,
        "deliveries": []
      }
    ],
    "recent": [
      {
        "id": "sh-001",
        "state": "pending-owner",
        "stateText": "待主人确认",
        "site": "bili",
        "siteLabel": "B 站",
        "title": "小鱼的测试视频：手作猫窝",
        "author": "测试作者甲",
        "url": "https://example.test/video/BV1TEST0001",
        "reason": "手工话题很合适",
        "confirmed": false,
        "createdAt": 1797667200000,
        "updatedAt": 1797667200000,
        "deliveries": []
      },
      {
        "id": "sh-002",
        "state": "pending-owner",
        "stateText": "待主人确认",
        "site": "douyin",
        "siteLabel": "抖音",
        "title": "<img src=x onerror=alert(1)> 测试标题",
        "author": "测试作者乙",
        "url": "javascript:alert(1)",
        "reason": "测试恶意文本只当文字显示",
        "confirmed": false,
        "createdAt": 1797667100000,
        "updatedAt": 1797667100000,
        "deliveries": []
      },
      {
        "id": "sh-000",
        "state": "delivered",
        "stateText": "已送达",
        "site": "bili",
        "siteLabel": "B 站",
        "title": "上一条已送达的测试视频",
        "author": "测试作者丙",
        "url": "https://example.test/video/BV1TEST0000",
        "reason": "",
        "confirmed": true,
        "createdAt": 1797660000000,
        "updatedAt": 1797660500000,
        "deliveries": [
          {
            "state": "delivered",
            "reason": "",
            "at": 1797660500000
          }
        ]
      }
    ],
    "quota": {
      "used": 1,
      "limit": 3,
      "remaining": 2,
      "day": "2026-12-19"
    },
    "config": [
      {
        "key": "autoShare",
        "label": "刷到好东西时想分享给你（你同意了才发到群里）",
        "kind": "flag",
        "value": true
      },
      {
        "key": "requireOwnerConfirm",
        "label": "分享到群之前必须问你",
        "kind": "flag",
        "value": true
      },
      {
        "key": "shareDaily",
        "label": "每天最多分享几次（同一个视频只算一次）",
        "kind": "number",
        "value": 3
      },
      {
        "key": "share",
        "label": "旧键：自动浏览后允许投递（W13 切换前仍生效）",
        "kind": "flag",
        "value": false
      },
      {
        "key": "shareGroup",
        "label": "旧键：唯一分享目标群号",
        "kind": "text",
        "value": ""
      }
    ],
    "note": "确认只代表同意投递；真正送达以平台回执为准。结果不明（unknown）不重试。"
  },
  "social": {
    "title": "关注收藏",
    "follows": [
      {
        "site": "bili",
        "siteLabel": "B 站",
        "kind": "follow",
        "targetId": "up-1001",
        "targetName": "测试 UP 主甲",
        "at": 1797600000000,
        "receiptId": "rc-001"
      }
    ],
    "interactions": [
      {
        "site": "bili",
        "siteLabel": "B 站",
        "kind": "like",
        "targetId": "BV1TEST0001",
        "targetName": "小鱼的测试视频：手作猫窝",
        "at": 1797660000000,
        "receiptId": "rc-002"
      },
      {
        "site": "douyin",
        "siteLabel": "抖音",
        "kind": "favorite",
        "targetId": "dy-2002",
        "targetName": "测试视频乙",
        "at": 1797650000000,
        "receiptId": "rc-003"
      }
    ],
    "counts": {
      "follows": 1,
      "likes": 1,
      "favorites": 1,
      "comments": 0,
      "other": 0
    },
    "available": true,
    "note": "账本只记录拿到平台回执的互动（按主人 + 站点 + 目标隔离）；未拿到回执的不会记为成功。"
  },
  "journal": {
    "title": "冲浪日记与记忆",
    "entries": [
      {
        "id": "d-001",
        "site": "bili",
        "siteLabel": "B 站",
        "scope": "live",
        "scopeLabel": "当前账号",
        "title": "小鱼的测试视频：手作猫窝",
        "author": "测试作者甲",
        "url": "https://example.test/video/BV1TEST0001",
        "summary": "看了一只猫窝教程，记下了材料清单。",
        "at": 1797667000000,
        "status": "ok",
        "invalid": false
      },
      {
        "id": "d-002",
        "site": "douyin",
        "siteLabel": "抖音",
        "scope": "live",
        "scopeLabel": "当前账号",
        "title": "测试短视频：天文入门",
        "author": "测试作者乙",
        "url": "https://example.test/video/dy-2002",
        "summary": "三分钟讲完行星顺序。",
        "at": 1797650000000,
        "status": "ok",
        "invalid": false
      },
      {
        "id": "d-003",
        "site": "bili",
        "siteLabel": "B 站",
        "scope": "legacy",
        "scopeLabel": "旧网上冲浪记录",
        "title": "旧网上冲浪：园艺小记",
        "author": "测试作者丁",
        "url": "https://example.test/video/BV1OLD0003",
        "summary": "迁移导入的旧记录，只读。",
        "at": 1795000000000,
        "status": "ok",
        "invalid": false
      }
    ],
    "scopes": {
      "live": 2,
      "legacy": 1
    },
    "total": 3,
    "memory": {
      "sharedSummary": "大肥鱼最近喜欢猫和手工，偶尔看看冷知识。",
      "experiences": [
        {
          "at": 1797667000000,
          "site": "bili",
          "title": "小鱼的测试视频：手作猫窝",
          "summary": "学会了用旧毛衣做猫窝。",
          "url": "https://example.test/video/BV1TEST0001"
        }
      ]
    },
    "note": "只展示公开见闻与主人共享摘要；群友/陌生人只能看到公开白名单字段。"
  },
  "permissions": {
    "title": "权限管理",
    "owner": {
      "label": "绑定主人",
      "value": "10***00"
    },
    "bindings": [
      {
        "platform": "qq",
        "site": "bili",
        "userId": "12***89",
        "at": 1797000000000,
        "state": "bound"
      }
    ],
    "groups": [
      "10***01"
    ],
    "capabilities": [
      {
        "key": "view",
        "label": "看视频 / 读公开日记 / 查进度",
        "member": true,
        "owner": true,
        "quota": "每人每日 5 次；每群每日 20 次"
      },
      {
        "key": "search",
        "label": "搜索视频（抖音）",
        "member": true,
        "owner": true,
        "quota": "每人每日 3 次；每群每日 10 次"
      },
      {
        "key": "request",
        "label": "申请互动（点赞 / 收藏 / 评论等，须主人审批）",
        "member": true,
        "owner": true,
        "quota": "每人每日 5 次"
      },
      {
        "key": "approve",
        "label": "审批申请、查看私有记忆、改配置",
        "member": false,
        "owner": true,
        "quota": "仅主人私聊 / 本地面板"
      }
    ],
    "ranks": [
      {
        "key": "groupQueryRank",
        "label": "群内看视频 / 查进度 / 读公开日记最低等级",
        "value": 1
      },
      {
        "key": "groupSearchRank",
        "label": "群内搜索视频最低等级",
        "value": 1
      },
      {
        "key": "groupRequestRank",
        "label": "群内提交互动申请最低等级",
        "value": 1
      }
    ],
    "quotas": [
      {
        "key": "searchDaily",
        "label": "每人每日搜索次数",
        "value": 3
      },
      {
        "key": "searchGroupDaily",
        "label": "每群每日搜索次数",
        "value": 10
      },
      {
        "key": "viewDaily",
        "label": "每人每日看视频次数",
        "value": 5
      },
      {
        "key": "viewGroupDaily",
        "label": "每群每日看视频次数",
        "value": 20
      }
    ],
    "config": [
      {
        "key": "groups",
        "label": "哪些群能用",
        "kind": "list",
        "value": [
          "10***01"
        ]
      },
      {
        "key": "write",
        "label": "大肥鱼能不能动你的号",
        "kind": "flag",
        "value": false
      },
      {
        "key": "auto",
        "label": "旧键：每日自动浏览",
        "kind": "flag",
        "value": false
      },
      {
        "key": "daily",
        "label": "旧键：每日额度",
        "kind": "number",
        "value": 3
      },
      {
        "key": "requests",
        "label": "旧键：每日申请次数",
        "kind": "number",
        "value": 5
      }
    ],
    "note": "审批与私有记忆只给主人私聊 / 本地面板；群友只看到公开内容。写操作默认关，需主人逐项审批。"
  },
  "diagnostics": {
    "title": "操作记录与故障诊断",
    "generatedAt": 1797667200000,
    "summary": {
      "generatedAt": 1797667200000,
      "total": 12,
      "byEvent": {
        "job.created": 2,
        "job.approved": 1,
        "share.delivered": 1
      },
      "byCode": {
        "OK": 9,
        "WRITE_DISABLED": 2,
        "BLOCKED": 1
      },
      "failures": [
        {
          "code": "BLOCKED",
          "count": 1,
          "lastAt": 1797667000000
        }
      ]
    },
    "counts": {
      "events": 2,
      "byCode": {
        "OK": 1,
        "BLOCKED": 1
      }
    },
    "recent": [
      {
        "at": 1797667100000,
        "event": "fallback.sent",
        "action": "comment",
        "code": "",
        "requestId": "req-002",
        "actor": "member",
        "target": "bili / video / BV1TEST0001",
        "message": "已降级说明"
      },
      {
        "at": 1797667000000,
        "event": "notify.blocked",
        "action": "",
        "code": "BLOCKED",
        "requestId": "req-001",
        "actor": "owner",
        "target": "douyin / page / home",
        "message": "需要人工验证"
      }
    ],
    "notices": {
      "paused": {
        "douyin": {
          "state": "blocked",
          "at": 1797666000000
        }
      },
      "pending": 0,
      "last": {
        "douyin": 1797666000000
      },
      "log": [
        {
          "at": 1797666000000,
          "site": "douyin",
          "state": "blocked",
          "event": "notify.paused",
          "text": "抖音进入风控暂停"
        }
      ]
    },
    "pauses": {
      "bili": false,
      "douyin": true
    },
    "capabilities": [
      {
        "site": "bili",
        "siteLabel": "B 站",
        "action": "like",
        "label": "可用",
        "supported": true,
        "reason": "",
        "lastFailureAt": 0
      },
      {
        "site": "bili",
        "siteLabel": "B 站",
        "action": "comment",
        "label": "未通过/平台不支持",
        "supported": false,
        "reason": "WRITE_DISABLED",
        "lastFailureAt": 1797660000000
      },
      {
        "site": "douyin",
        "siteLabel": "抖音",
        "action": "like",
        "label": "未通过/平台不支持",
        "supported": false,
        "reason": "BLOCKED",
        "lastFailureAt": 1797650000000
      }
    ],
    "warnings": [],
    "exportAvailable": true
  }
};
