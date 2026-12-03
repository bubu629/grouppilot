# GroupPilot

> **Telegram 群组运营、积分激励体系与自动化卡密/抽奖 Mini App 解决方案**

GroupPilot 是一套面向 Telegram 社群运营者与独立开发者的群组自动化与用户留存工具。通过 Telegram Mini App 交互界面结合边缘计算架构，帮助社群将日常互动转化为可沉淀的积分资产，打通**群组运营 — 积分商城 — 卡密发放 — 原生 Stars 抽奖**闭环，降低人工审核与重资产运维成本。

* **Bot 入口**：[https://t.me/grouppilot6299bot](https://t.me/grouppilot6299bot)
* **Mini App 直连**：[https://t.me/grouppilot6299bot/app](https://t.me/grouppilot6299bot/app)
* **Mini App 域名入口（`t.me.app` 格式）**：`https://t.me.app/grouppilot6299bot/app`
*

---

## 核心亮点

* **群组运营与用户留存**：围绕社群活跃与忠诚度建设，提供清晰的互动激励路径，提升群成员粘性与长期留存。
* **积分体系与自动化卡密商城**：支持积分获取与兑换流程，结合自动卡密发卡/核销机制，提升虚拟权益与数字商品交付效率。
* **Telegram 原生 Stars 抽奖联动**：融合 Telegram 原生 Stars Giveaway 玩法，用轻量互动活动拉动群内参与度与传播裂变。
* **边缘计算与轻量架构**：基于 Cloudflare Pages / 边缘计算与自动化流水线构建（含 `.github/workflows` 工作流与多端 `apps` 目录），响应快、维护成本低，适合持续迭代与独立部署。

---

## ✨ 最新重磅更新：硬核反垃圾与昵称广告号自动封禁

专治广告号“不发消息只挂营销昵称”（如 `苹。果。机。子`、`全球号铺`）以及使用标点、符号、隐形字符拆分绕过关键词过滤的黑产套路：

- 🛡️ **文本深度归一化清洗：** 自动剥离中英文标点、空格、特殊符号及零宽隐形字符（Zero-Width Characters），将干扰拆分词一秒还原匹配，彻底封死绕过空间。
- 👤 **全维度身份 + 正文联合扫描：** 覆盖入群瞬间（`new_chat_members`）、成员改名（`chat_member`）以及群内消息/编辑消息（`message` / `edited_message`），同步检测 `first_name`、`last_name`、`username` 与消息正文。
- ⚡ **命中即秒封并清消息：** 非管理员账号一旦命中屏蔽词库，自动触发 `banChatMember`（开启 `revoke_messages`）永久移出并撤回历史消息；支持中英文逗号、顿号、换行混排词库。
- 🔗 **防外链与广告拦截：** 一键拦截外部链接、`t.me` 跳转及 `@` 广告引流，支持管理员白名单自动放行。

---

## 🧩 一站式群组运营与变现套件

- **入群欢迎与活跃激励：** 自定义入群欢迎语、每日签到与群内积分排行榜。
- **积分商城与自动发卡：** 支持虚拟商品兑换与卡密（Redeem Code）自动私信发货。
- **定时周期播报：** 支持自定义分钟级周期自动播报（发新删旧，保持群面整洁）。
- **Native Stars 抽奖与商业招租：** 原生接入 Telegram Stars 抽奖（Giveaway）及群置顶赞助广告位招租。


