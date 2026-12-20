# okACG-tools

将 ASMR.ONE 作品按原目录保存为 ZIP，核对 MetaFusion 作品及发行版，经用户 OAuth 设备授权后整包投稿到 okACG。附带 [Agent Skill](skills/okacg-import/SKILL.md)。

仅处理有权下载的材料。投稿还需取得传播许可。MIT 仅覆盖本项目代码与文档。工具不接收来源账号、Cookie 或站点密码。

## 安装与下载

需要 Node.js 24 或更新版本。在 PowerShell 中运行以下命令，将示例编号换成自己的作品。只查来源和下载无需登录 okACG。

```powershell
git clone https://github.com/Tiny-Lane/okACG-tools.git
Set-Location okACG-tools
npm ci
node src/cli.ts inspect RJ000123
node src/cli.ts download RJ000123
```

也接受数字编号及 https://asmr.one/work/123 形式的链接。下载目录默认为 `downloads/123/`，可在编号后追加输出根目录。已存在的作品目录不会被覆盖。

- `original.zip` 由 yazl 流式打包，使用 Store 和按需 ZIP64。所有版本、声道、文本和封面均保留，按来源文件名和目录写入。只使用公开 mediaDownloadUrl，无试听回退。校验文件长度，下载链接缺失、非允许域名、重定向或路径冲突都会中止。
- `manifest.json` 保存作品资料、文件清单、大小与 ZIP 的 SHA-256，不保存下载地址。散列用于本地一致性校验，不能替代来源鉴定。
- 服务端保存一份 ZIP，对音频建立路径和字节范围索引。在线播放支持 WAV、MP3、FLAC、M4A、OGG、Opus、AAC 和 WebM 中浏览器可解码的内容。附件和其他格式仍在原包中。不要对音频再做 Deflate 压缩。

## 登录与核对

默认站点为 https://test.okacg.cc 。可通过 OKACG_URL 指定兼容站点的 HTTPS 根地址。凭据按站点保存在用户目录 `.okacg-tools`，请使用私人系统账户。不要给 agent 粘贴令牌。

```powershell
node src/cli.ts login
node src/cli.ts whoami
node src/cli.ts search "作品原题"
node src/cli.ts bindings WORK_ID
node src/cli.ts tracks MEDIUM_ID
```

保持 login 运行，在浏览器打开终端给出的 /device 地址，由本人输入短码核对账号与权限。短码有效十分钟，授权两小时。默认仅允许目录和本人的投稿状态查询、读取用户名和角色、原档投稿。在设置的 MetaFusion 页可随时撤销。

用返回的真实 ID 替换命令中的占位符。按品番、日期、社团、语言、目录和时长核对候选。WORK_ID 使用 bindings 返回的规范 work.id，RELEASE_ID 取自对应 releases 数组。整包允许多碟和多个音质目录。

## 补全 MetaFusion

仅在需要写入时，在站点设置中绑定自己的 MetaFusion 访问令牌，再执行 `node src/cli.ts login --edit`。新登录会替换本机旧授权。查看 [Skill 的字段表](skills/okacg-import/SKILL.md) 准备一个 JSON 文件。示例为向已核实的发行版添加缺失的碟片。

```json
{"releaseId":"RELEASE_ID","title":"Disc 1"}
```

```powershell
node src/cli.ts edit medium data.json --confirm
```

支持 work、release、medium、track 和 patch，patch 在 --confirm 后追加作品 ID。待审核的编辑退出码为 2。等待合入，再重新查询。不要盲目重试写入。

## 预检和上传

```powershell
node src/cli.ts plan downloads/123 WORK_ID RELEASE_ID
node src/cli.ts upload downloads/123 WORK_ID RELEASE_ID --confirm SHA256
node src/cli.ts logout
```

先看 plan，确认目标站点、账号、版权、分级、发行版和文件数。SHA256 用输出中的完整值替换。工具会复核散列、作品关联、RJ 品番冲突和本人同版投稿。来源未明确全年龄时按成人内容处理。管理员会直接发布，普通用户需等待审核。成功时返回资产 ID、状态和索引曲目数。站点默认整包上限 16 GiB，最多 10000 项。当前分片上传不支持跨进程续传，中断后先检查“我的上传”，再决定是否取消失败任务并重试。

## 安装 Codex Skill

在仓库根目录执行一次，已有同名 Skill 时先核对版本。自定义 CODEX_HOME 时调整目标路径。

```powershell
$dest = Join-Path $HOME ".codex/skills/okacg-import"
if (!(Test-Path $dest)) { Copy-Item -Recurse skills/okacg-import $dest }
```

在仓库中开启新会话，例如「用 $okacg-import 核对 RJ000123，先列出 MF 候选和缺失资料」。只要求核对时不会要求执行投稿。

## 开发

`npm run check` 运行 TypeScript 检查。`npm test` 使用虚构文件验证 ZIP、路径与错误处理，无需账号。
