# okACG-tools

把作品链接或本地原档交给 Agent，用一句话完成 okACG 投稿。

你决定投什么、投到哪里、是否允许修改 MetaFusion。Agent 负责找条目、核对发行版、检查重复投稿、整理原档和上传。遇到同名作品、版本冲突或条目待审，它会停下来告诉你原因。

## 可以这样说

**先看看能不能投**

> 帮我看看这个作品链接对应 MetaFusion 的哪个版本。列出缺失的资料，先别下载、编辑或投稿。

**从本地投稿**

> 把我选中的这本 EPUB 投稿到 okACG。核对书名、出版社和卷号，有多个版本就先问我。保留原文件。

**整理音声原档**

> 这部音声我有发布许可。请保留 WAV、MP3、台本和封面，核对曲目，补全 MetaFusion 缺失的资料后投稿。如果已经投过就跳过。

## 第一次使用

需要支持 Skill 的 Agent 和 **Python 3.11 或更新版本**。工具只用 Python 标准库。使用 Codex 时，可以直接把下面这句话发给它。

> 请从 https://github.com/Tiny-Lane/okACG-tools 安装 okacg-import Skill，检查我的 Python 环境，带我完成授权。先不要修改条目或上传文件。

安装后打开新会话，输入 `$okacg-import` 和你的需求。首次使用 Python 版需要重新授权。之前下载过的作品可以直接把原档交给 Agent 重新整理。

### 账号授权

默认使用 [okACG 测试站](https://test.okacg.cc/)。如需其他兼容站点，请先告诉 Agent 目标地址。

- **登录 okACG**。Agent 会给你设备短码。请在[设备授权页](https://test.okacg.cc/device)自行输入，核对账号和申请的权限后确认。短码有效 10 分钟，登录授权有效 2 小时。
- **允许编辑 MetaFusion**。需要自动补全条目时，在 [MetaFusion 开发者中心](https://findverse.cc/developer?tab=keys) 创建具有 `catalog.entity.edit` 权限的个人令牌，直接填到 [okACG 的 MetaFusion 设置](https://test.okacg.cc/settings?tab=meta)。你也可以只授权投稿，使用已存在的条目。

请勿将密码或令牌粘贴到聊天中。随时可以让 Agent 检查授权，或在站点设置中撤销设备授权。

## 哪些内容可以投稿？

| 类型 | 支持的原档 |
| --- | --- |
| 音声 | 原始音轨、多个音质版本及附件，按原目录打包为 ZIP。已有 ZIP 的音轨须使用 Store 模式 |
| 漫画 | 图片目录、ZIP、CBZ、EPUB、PDF |
| 小说 | EPUB、PDF、TXT、Markdown |
| 视频 | MP4、M4V、WebM |

可以提供 ASMR.ONE 作品链接、RJ 编号、其他网站允许下载的原档地址，或指定本地文件夹。对于需要登录或没有公开原档地址的站点，请使用该站允许的导出方式。文件不会被转码。

## 投稿后会发生什么？

Agent 会返回投稿链接、审核状态和原档保存位置。普通用户的投稿需要审核，**管理员投稿会直接发布**。只说“先核对条目”时，Agent 只查资料。说“只生成投稿计划”时，它会下载并校验原档，等你确认后再投稿。上传中断后可以让 Agent 检查“我的上传”，避免重复投稿。

请只下载和分享你有权使用的内容。[MIT 许可](LICENSE)适用于本工具，不包含第三方作品。
