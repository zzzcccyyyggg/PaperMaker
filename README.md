# PaperMaker · 阅稿

在手机上阅读服务器里的 LaTeX 论文，在正文原位改字，选句接着主机上的原对话提问，逐处审阅 AI 的修改，再编译 PDF。手机阅读器使用 KaTeX 和 PDF.js，服务器上的编译、SyncTeX 源码定位和改稿审阅来自 Papilot 0.15.0。[Papilot 项目](https://github.com/PapilotAI/papilot)

## 本机运行

需要 Linux、Git 和 Node.js 22.22 或更高版本。

```sh
git clone https://github.com/zzzcccyyyggg/PaperMaker.git ~/paper-mobile
cd ~/paper-mobile
npm ci
npm test
npm start
```

默认监听本机的 8788 端口。首次运行会打开示例稿，点顶部的「打开论文」即可选择自己的目录。配置 HTTPS 中转后，手机可从自己的域名或公网 IP 访问 `/mobile/`。[本机打开阅稿](http://127.0.0.1:8788/mobile/)

## 通过公网服务器访问

中转机用 Caddy 提供 HTTPS 和 HTTP Basic 登录，通过 FRP 的 STCP visitor 转发到论文机的 `127.0.0.1:8788`。域名模板使用 `PAPER_PUBLIC_HOST` 和 `PAPER_TUNNEL_UPSTREAM`。公网 IP 模板使用 `PAPER_PUBLIC_IP`、短期 IP 证书和 Unix socket，并通过 TCP 80 完成 HTTP-01 验证。[域名模板](deploy/Caddyfile.paper) · [IP 站点模板](deploy/Caddyfile.ip)

在 Caddy 进程的环境里设置 `PAPER_WEB_USER` 和 `PAPER_PASSWORD_HASH`。可以用 `caddy hash-password` 交互生成密码哈希。论文机的本地文件 `.runtime/relay/papilot.env` 里，`PAPILOT_PUBLIC_ORIGIN` 对应公网 HTTPS 地址，`PAPILOT_TAILSCALE_LOGIN` 对应同一个网页用户名。Caddy 把已验证的用户名传给上游。

论文机和中转机各自保管 FRP 配置。仓库提供两端的 systemd 服务模板。[论文机 FRP 服务](deploy/paper-mobile-frp.service) · [中转机 visitor 服务](deploy/paper-mobile-visitor.service)

## 打开自己的论文

点页面顶部的「打开论文」，输入服务器上的论文目录，支持 `~/`。项目包含多个主文件时，可以填入相对于该目录的主文件路径，例如 `manuscript/main.tex`。

- **直接打开**适合独立目录或 Git 仓库根目录。保存会写入这里的 `.tex` 文件。Papilot 会为尚未使用 Git 的目录建立初始版本，并记录主文件设置。
- **导入副本**适合处在另一个 Git 仓库内的论文子目录。稿件、图片和文献会复制到 `.runtime/data/mobile-papers/`。手机上的编辑与 AI 改稿写入副本，段落问答仍可接续原目录下的 CLI 会话。复制时会跳过符号链接和多数隐藏文件。

## 阅读、问答和改稿

- **阅读**按主文件的引用顺序展开章节，用目录跳转，点击正文选择段落。点表格引用或文献引用可在原处展开。公式按手机宽度排版，复杂模板和自定义命令可在 PDF 中查看最终版式。
- **阅读设置**可放大或缩小正文，调整字体、行距、纸色与字色，设置记在当前设备。双语排版按句显示中文在上或英文在上，支持原文含公式、引用的正文和图表题注。
- **批注本**按论文保存选句、标亮颜色和笔记。长按选文点「批注」，可以只标亮，也可以写下想法。在其他设备打开这篇稿子也能定位、编辑和删除批注。
- **划词翻译**、翻译器和双语正文默认由 Google 翻译。论文机代为请求，手机无需密钥。Google 网页通道限流时，未取得 Google 译文的句子自动使用 DeepL 免费 API。双语正文会在这些译文旁标注 DeepL，划词卡和翻译器也会显示来源。限流结束后，新句子优先使用 Google。翻译器里也可把当前选文打开到 Google 或 DeepL 网页。阅读设置里也能换回论文机离线翻译。点译文卡的「展开」可修改、互换两栏。点双语正文中的某一句，再点「翻译」和「保存对照译文」可长期保留中文校订。要修改稿件，点「将英文／中文放入原稿草稿」，核对后点「保存本段」。标记如 `⟦1⟧` 对应原来的公式或引用。需要处理专业术语时，翻译器可选择「Claude 精译 · Bridge」，点「翻译」才将输入栏文字发给控制端，使用独立的临时请求。
- **DeepL API** 可在「阅读设置 → 连接 DeepL API」选择已有的 API 套餐，验证并保存密钥。免费 Developer / Free 使用 `api-free.deepl.com`，付费 Growth / Pro 使用 `api.deepl.com`。验证只查询用量。要启用翻译，在「阅读翻译服务」中选对应的 DeepL 选项。付费翻译按所选 API 套餐计量。两种密钥分别保存在数据目录的私有文件中，也可通过环境变量 `PAPER_MOBILE_DEEPL_FREE_KEY` 或 `PAPER_MOBILE_DEEPL_PAID_KEY` 提供。各引擎分别缓存译文，人工校订优先显示。[DeepL 官方套餐说明](https://support.deepl.com/hc/en-us/articles/360021200939-DeepL-API-plans)
- **原位编辑**时，点正文，再点「编辑」。普通文字和加粗等格式可就地改写，公式、引用和自定义命令保留原始 TeX。点「LaTeX 源码」可改这些对象。「常用 LaTeX 语法」按格式、公式、引用和结构提供可插入的模板。收起编辑会保留本机草稿，保存时会检查电脑上的并发改动。「AI 改稿与审阅」可生成修改建议并逐处确认。
- **对话**可以解释一句话、核对出处，也可以继续别的话题。长按选中文字，点「讨论」把它加入本轮。要从几处取材，可逐段点「＋摘录」。在「本次摘录」中查看、编辑或移除材料，也可自行加入相邻段落及所引材料。直接从底部「对话」进入可以接着聊天。
- **接回主机会话**时，打开「对话 → 切换对话 → 连接主机已有对话」。选择「Claude Workspace · Bridge 控制端」，先挑工作区，再挑该目录的对话。工作区旁显示对话总数，当前工作区排在最前。对话按最近活动排序，每页 20 条，点「显示更早的对话」继续翻页。也可手动填写原目录，或在选择工作区前直接粘贴原生 UUID。点「连接这条会话」后会记住原工作区。打开「已保存的对话」，按目录展开即可切换。主机切换项目后，网页仍可接续原生对话，用已有上下文和选定摘录讨论。非当前工作区的网页提问使用控制端 Claude 的纯对话模式。要在主机端使用项目工具，可以用「主机终端」里的恢复命令切回原目录。本机 Codex 和 Claude Code 也可指定原工作目录。对话可以命名、固定，所选对话会按论文记在服务器上。
- **终端接续**在对话里的「主机终端」。可以复制恢复命令、复制问题与摘录，或在手机上打开 SSH 客户端。Bridge 原会话仍在运行时，可将内容粘贴到原终端。如果控制端上已核实该进程所在的 tmux 窗格，页面给出连接该窗格的命令。网页提问只发送消息，不执行 Bridge 工具。
- **本机 AGY（Antigravity CLI）**使用主机已有的登录。在「连接主机已有对话」里选择「本机 AGY · Antigravity」，按工作区挑选对话，或直接粘贴原生会话 ID。也可以在「新建对话」中选择 AGY。手机发送摘录时会延续所选 ID 的上下文。原终端占用会话期间可查看近期记录、复制提问，退出原终端后刷新即可在网页续聊。「主机终端」可复制进入原目录并运行 `agy --conversation` 的命令。[AGY 会话文档](https://antigravity.google/docs/cli/conversations/)
- **用 AGY 改段落**时，打开「编辑 → AI 改稿与审阅」，选 AGY 后点「生成改稿建议」。可以离开页面，之后回到这段查看结果。点「放入本段草稿」可以继续编辑，点「保存本段」才会写回论文。
- **PDF**显示服务器编译的真实稿件。可单独缩放 PDF 或点「适合宽度」复位。「对照 PDF」会尝试跳到当前段落所在页。右上角的「工作台」可打开 Papilot 的完整项目界面。

## 资料库和仓库终端

底部的「资料库」按当前论文显示三类资料。

- **文献库**沿用 Papilot 的 BibTeX 条目和已有 PDF。在正文点引用，再点「在资料库查看关联」，可以查看该文献的仓库和实验。在文献详情点「关联资料」可批量绑定或解除关联。
- **代码库**可登记本地 Git 工作区或外部 HTTPS 仓库页面。同一个仓库能关联多篇文献和多个实验。登记本地路径后，可从仓库详情打开终端。
- **实验库**记录实验状态、方法、结果和记录位置。每个实验可关联多篇文献和多个仓库。本地仓库的版本留空时，保存会记录当时的完整提交号。外部仓库需要手动填写提交号。移除资料只删除登记记录和关联。

右上角「终端」提供交互式 Bash。选择论文工作区或关联的本地仓库后，可用 Git、Vim 等本机工具操作其中的文件。终端通过 Bubblewrap 挂载选定的工作区，使用临时主目录和独立的离线网络环境。点「返回论文」后，30 分钟内可在同一浏览器标签页接回会话。点「结束会话」可立即关闭。终端使用系统的 `/usr/bin/bwrap` 和 `/bin/bash`。[xterm.js](https://github.com/xtermjs/xterm.js) · [Bubblewrap](https://github.com/containers/bubblewrap)

## 运行和维护

编译 PDF 需要 `latexmk`、相应的 LaTeX 引擎、`synctex` 和论文使用的宏包。PDF 插图预览使用 `pdftoppm`。想使用中英离线翻译时，运行 `python3 tools/install-translation.py`。安装器会校验模型文件，并把依赖和权重放到 `.runtime/translation/`。[Argos Translate](https://github.com/argosopentech/argos-translate)

`npm start` 在前台运行。通过 systemd 托管时，可在论文机上查看服务和日志。[论文机网页服务](deploy/paper-mobile.service)

```sh
systemctl --user status paper-mobile.service paper-mobile-frp.service
journalctl --user -u paper-mobile.service -n 50
```

写作助手复用服务账户的 CLI 登录。可通过 `PAPILOT_CODEX_BIN`、`PAPILOT_CLAUDE_BIN` 或 `PAPER_MOBILE_AGY_BIN` 指定可执行文件。`PAPER_MOBILE_PORT` 设置监听端口，`PAPER_MOBILE_DATA` 设置项目和问答记录的存放目录，默认为 `.runtime/data/`。
