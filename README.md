# okACG-tools

由 Agent 驱动的 okACG 投稿工具。Agent 读取来源、核实版权与 MetaFusion 条目、选择发行版。TypeScript CLI 处理授权、原档下载、文件校验、查重和分片上传。站点按原有审核规则处理投稿。

[Agent Skill](skills/okacg-import/SKILL.md) · [来源清单规范](source.schema.json) · [示例](examples) · [MIT](LICENSE)

## 安装

使用 Node.js 24 或更新版本。在 PowerShell 中执行以下命令。

```powershell
git clone https://github.com/Tiny-Lane/okACG-tools.git
Set-Location okACG-tools
npm ci
$dest = Join-Path $HOME ".codex/skills/okacg-import"
if (!(Test-Path $dest)) { Copy-Item -Recurse skills/okacg-import $dest }
```

已安装旧版时，先确认本地没有自定义修改，再同步 SKILL.md 和 agents/openai.yaml。自定义 CODEX_HOME 时调整路径。在仓库内的新会话中可使用以下指令。

> 用 $okacg-import 检查投稿授权。从我提供的作品页整理原档，核对 MetaFusion 中的具体发行版，补全我已授权编辑的缺失字段。仅在资料一致且有传播许可时提交。已存在的投稿跳过，遇到歧义或待审条目就停下并报告。

## 配置两端权限

默认目标为 https://test.okacg.cc 。可通过 OKACG_URL 指定兼容的 HTTPS 站点根地址。仅在可信设备运行。

1. 在 [MetaFusion 开发者中心](https://findverse.cc/developer?tab=keys) 为本人创建带 `catalog.entity.edit` 的个人访问令牌，或使用已有的对应授权。将其**只填在** [okACG 的 MetaFusion 设置](https://test.okacg.cc/settings?tab=meta)。自建站点使用对应的服务地址。
2. 运行 `node src/cli.ts setup`。保持终端运行，由本人打开终端指示的设备页，输入短码并核对账号和权限。默认申请目录读取、原档和多媒体投稿、代理编辑 MF。短码有效十分钟，访问令牌有效两小时。重新授权会替换本机同站点的旧授权。
3. 运行 `node src/cli.ts doctor`。返回 `ready: true` 代表站点允许该账号投稿、设备权限齐全、绑定的 MF 凭据有效且具有实体编辑权限。编辑仍可能进入 MF 审核。管理员投稿会直接发布。

| doctor 输出 | 操作 |
| --- | --- |
| okacg 为 login_required 或 expired，或 metaEdit 为 scope_required | 运行 setup |
| metaEdit 为 not_connected、invalid 或 read_only | 在站点设置连接有编辑权限的 MF 令牌 |
| metaEdit 为 unavailable | 检查上游服务，勿自动重试写入 |
| canUpload 为 false | 当前账号不满足站点投稿条件，停止投稿 |

仅下载无需授权。只使用音声投稿和目录查询可用 `login`，额外媒体类型用 `login --media`，代理编辑另加 `--edit`。用 `whoami` 查看身份。用 `logout` 或站点设置撤销授权。工具凭据按站点存放在用户目录 .okacg-tools，MF 凭据由站点托管。不要把密码或令牌交给 Agent，禁止将凭据写入来源清单。

## 让 Agent 接入任意来源

站点有合法原档直链、公开 API 或可导出的本地文件时，Agent 按 [规范](source.schema.json) 生成一个本地 JSON。无需在主程序添加域名或站点分支。登录后才可导出的资料先由用户通过来源网站正常导出，再用本地文件方式。程序不执行清单里的脚本，不复用浏览器会话，不负责通用网页抓取或解锁受限下载。

```json
{
  "source": "https://publisher.example/book/17",
  "id": "book-17",
  "title": "示例作品 第 1 卷",
  "mediaType": "novel",
  "nsfw": false,
  "files": [
    {"path": "第一卷.epub", "url": "https://cdn.example/book-17.epub"}
  ]
}
```

- `source` 为公开来源页，排除查询参数和凭据。用 `id` 保存稳定的站内编号。核实后可提供发行品番 `catalogNumber` 和发行日期 `release`。未明确全年龄时从严分级。
- 每个文件指定原始 `path`，搭配 `url` 或 `local` 二选一。可附 `size`（字节）和 `sha256`。多个 CDN 可重复传 `--origin`。只传本人核准的 HTTPS 来源，不跟随重定向，不向来源发送站点令牌。本地相对路径须限制在显式选定的目录内。
- 以下示例使用保留域名。实际下载时替换为已获许可的文件。不要把临时下载地址提交到版本库。

```powershell
node src/cli.ts inspect examples/remote.json
node src/cli.ts download examples/remote.json --origin https://cdn.example
node src/cli.ts download examples/multisite.json --origin https://illustrations.example --origin https://pages.example
node src/cli.ts download examples/local.json --local-root ./originals
```

保留 ASMR.ONE 快捷输入，支持 RJ 号、数字编号和作品链接。只使用来源提供的原档地址，不使用试听或转码流。

```powershell
node src/cli.ts inspect RJ000123
node src/cli.ts download RJ000123
```

| mediaType | 原档处理 |
| --- | --- |
| audio | 多轨及附件按原目录打包为 Store ZIP/ZIP64。已有 ZIP 原样保留，包内音轨须为 Store |
| manga | 单份 ZIP、CBZ、EPUB、PDF 原样保存，图片列表按原目录打包 |
| novel | 单份 EPUB、PDF、TXT、MD、Markdown |
| video | 单份 MP4、M4V、WebM |

一个清单对应一个发行版。默认写入 downloads 下的独立目录，不覆盖已有原档。生成的 manifest.json 保存本地校验值和文件清单，不含临时下载地址。音声播放使用 ZIP 内字节映射，浏览器需要支持相应编码。

## 关联、编辑与自动投稿

```powershell
node src/cli.ts candidates source.json
node src/cli.ts search "作品原名"
node src/cli.ts bindings WORK_ID
node src/cli.ts tracks MEDIUM_ID
```

按原题、品番、日期、语言、卷号和创作者交叉核对。使用 bindings 返回的规范 work.id 和对应 releases 中的 release.id。只补全已核实的缺失字段。按 [Skill 中的编辑字段表](skills/okacg-import/SKILL.md) 准备独立 JSON，执行 `node src/cli.ts edit medium data.json --confirm` 等命令。编辑待审时停止，合入后重新查询正式 ID。

**自动流程**适用于已授权该作品和目标站点、Agent 已核实关联的任务。以下命令中的 ID、输入和来源需替换为真实值。

```powershell
node src/cli.ts run source.json WORK_ID RELEASE_ID --origin https://cdn.example --submit
```

run 检查双端授权、发行版关系及已有投稿，再获取原档并复核，最后提交。去掉末尾 `--submit` 只下载和生成计划。来源清单无法指定投稿目标或触发提交。同一账号、作品、发行版和媒体类型有现存投稿时返回 skipped。程序不会根据标题自动选取第一条结果。

**分步流程**适用于已下载、需要审阅计划或仅授权投稿的场景。DIR 取自下载结果，SHA256 取自计划。

```powershell
node src/cli.ts plan DIR WORK_ID RELEASE_ID
node src/cli.ts upload DIR WORK_ID RELEASE_ID --confirm SHA256
```

标准输出为 JSON，进度和错误写入标准错误。退出码 0 表示命令成功（检查 skipped 和 status），1 为失败，2 为编辑待审，3 为完整授权尚未就绪。上传成功返回 assetId、状态和作品链接。当前跨进程不能续传，失败先查“我的上传”，避免重复投稿。普通用户与管理员均须遵守来源许可、传播权限和目标站点规则。

## 开发

运行 `npm run check` 和 `npm test`。测试使用虚构文件与模拟响应，无需个人凭据。MIT 仅适用于工具代码和文档，不授予第三方内容使用权。
