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

使用支持 Skill 的 Agent 和 **Node.js 24 或更新版本**。可以把这段话直接发给 Codex。

> 请从 https://github.com/Tiny-Lane/okACG-tools 安装 okacg-import 和运行依赖，再从 https://github.com/MoeClub-Open/metafusion-skills 安装配套的编目、命名和关系查询技能。检查环境，带我完成投稿授权。先不要修改条目或上传文件。

装好后，告诉 Agent 要处理的作品和允许的操作即可。也可以用 `$okacg-import` 指定投稿技能。

### 两个账号分别授权

- **投稿到 okACG** 时，Agent 会给你设备短码。请在[设备授权页](https://test.okacg.cc/device)自行输入，核对账号和权限后确认。短码有效 10 分钟，授权有效 2 小时，可在[工具授权](https://test.okacg.cc/settings?tab=tools)撤销。默认使用 [okACG 测试站](https://test.okacg.cc/)，其他实例请先告诉 Agent 地址。
- **查资料或补全条目** 由 [MetaFusion 官方技能](https://github.com/MoeClub-Open/metafusion-skills)处理。可以用已连接的 MetaFusion MCP，或让 Agent 引导你在本机配置官方技能。编辑时由你单独向 MetaFusion 授权。已有明确的作品和发行版时，投稿只需 okACG 授权。

请勿把密码或令牌发到聊天里。okACG 不接收或保存你的 MetaFusion 个人令牌。若新条目需要审核，Agent 会给出审核链接，等合入后再核对发行版并继续投稿。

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
