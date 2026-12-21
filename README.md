# AI 员工浏览器插件

电脑 Chrome 插件整页：左面 AI 头像，右面大对话框。
界面组件全用我们自己的 Apple Design 组件库（@liusize1993/apple-design）。

## 规则

- 不选头像是群聊，选一个是单聊，再点一次回群聊。
- 群聊里打 @ 或点 @ 按钮，可以 @ 一个或多个，只有 @ 到的回复。
- 每条回答可以转发给一人或多人，转发时能附加消息，收件人在群里回复。
- 未登录的 AI 是虚线圆圈加号，下面是网站图标，点击跳转到那个网站登录。
- 左面一个列表排到底，不分已登录未登录，接通的在上面，未登录的在下面。

## 这一版

豆包先真接通：监听登录状态、当前模型、生成中、完成、报错和额度原文，
在插件整页发的问题会填进豆包页面发出去，回答实时回到大对话框。
新任务优先切工作模式，能确认当前在对话模式才切，确认不了不乱点。

百度搭子、Gemini、GPT、DeepSeek、Qwen 先以未登录虚线加号排在下面，
点击跳转各自网站。逐个接通时给每家加一个 content script 适配器，
名单在 src/employees.ts，豆包适配器在 src/content/doubao.ts。

## 安装

1. 解压安装包，得到一个文件夹，里面有 manifest.json。
2. Chrome 打开 chrome://extensions，右上角打开开发者模式。
3. 点加载已解压的扩展程序，选这个文件夹。
4. 点工具栏插件图标，打开 AI 员工整页。
5. 豆包没登录时左面是虚线加号，点它去豆包网站登录，回来自动变头像。

权限只给了 doubao.com 两个域名加标签页、存储、通知，没有所有网站权限。

## 开发

npm install 后 npm run build，产物在 dist。
整页界面 src/App.tsx，后台 src/background.ts，豆包监听 src/content/doubao.ts。
加 ?demo=1 打开整页看示例数据，正式版不模拟任何员工回答。

## 本地桥接口（给 Muse 调用）

PC 上跑一个本地桥服务，Muse 就能用 curl 给员工派活，不用点整页。

- 桥服务在 bridge/，Node TypeScript，只监听 127.0.0.1:18766，外网进不来。
- 插件 background 每 2 秒轮询桥取待办任务，走和整页一样的发送流程，
  状态和回答回写桥。桥没开时插件静默跳过，整页照常用。
- 全部接口要带请求头 X-Bridge-Token。没有默认 token：桥首次启动随机生成
  并保存到 bridge/token.txt，插件整页左栏底部填同一个；Docker 版由
  managed policy 注入。也可以用环境变量 BRIDGE_TOKEN 指定。

接口清单：

- POST /ask {employee:"doubao", text:"..."} 返回 {jobId, status:"queued"}
- GET /jobs/:id 返回 {status: queued|sent|generating|done|error, text, detail}
- GET /status 返回员工状态和队列计数
- GET /pending 插件取活专用，取走标记 sent
- POST /jobs/:id/result 插件回写状态和回答
- POST /employee-state 插件上报员工状态

Muse 调用示例（SSH 到 PC 后）：

    TOKEN=$(cat bridge/token.txt)
    JOB=$(curl -s -H "X-Bridge-Token: $TOKEN" -H "content-type: application/json" \
      -X POST http://127.0.0.1:18766/ask \
      -d '{"employee":"doubao","text":"用一句话回答：1加1等于几"}' | python -c "import sys,json;print(json.load(sys.stdin)['jobId'])")
    curl -s -H "X-Bridge-Token: $TOKEN" http://127.0.0.1:18766/jobs/$JOB
    # status 变 done 时 text 就是回答；generating 时 text 是已生成部分

桥服务启动（Windows）：

1. bridge 目录里 npm run build，生成 dist/server.js（需要 esbuild，
   插件根目录 npm install 过就有）。
2. 双击 bridge/start.bat，或 node bridge/dist/server.js。
3. 开机自启：任务计划程序新建任务，触发器选登录时，操作选启动程序
   node，参数填 bridge\dist\server.js 的完整路径，起始于填 bridge 目录。

权限在原来基础上只加了 http://127.0.0.1:18766/* 一个本机地址。

## 自动更新

Docker 里的 Linux Chromium 用自托管更新：manifest 的 update_url 指向
GitHub Pages 的 updates.xml，浏览器定期检查，有新版自动下载签名 CRX 安装。
容器里用 ExtensionSettings policy 首次安装，模板在 docker/policy.example.json，
把 EXTENSION_ID 和 bridgeToken 换成本地值，policy 文件只放本机不进仓库。
Windows Chrome 不允许商店外自托管自动更新，本机版仍手动加载，或走 Chrome Web Store。

发版：node scripts/release.mjs patch，构建并签名打包 release/*.crx.b64 和
updates.xml，推到 GitHub 后 Actions 自动部署 Pages。签名私钥在本机
~/.config/ai-employee-plugin/extension.pem，不进仓库，丢了不能再更新同一扩展。

## 本地配置

敏感配置不进仓库：桥 token 在 bridge/token.txt（首次启动随机生成），
Docker policy 在本机 policy 文件，签名私钥在本机 ~/.config。
仓库只放模板：bridge/token.txt.example、docker/policy.example.json、.env.example。
