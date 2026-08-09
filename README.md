# 2026 暑假宝典云协作版

这是从单机 HTML 升级后的 Cloudflare SaaS 项目。原来的学习任务、平板界面、拖拽排程、10 步撤销/重做、智能排程、宠物状态、文档素材和导入/导出功能均保留；账号、家庭工作区和学习进度改为云端保存。

## 已实现

- 邮箱注册、登录和 30 天安全会话
- 注册时自动创建家庭工作区
- 邀请码加入家人的工作区
- 一个账号可创建、加入和切换多个工作区
- 任务新增、编辑、删除、完成、拖拽、排序、缓冲日和 Delay +1 天云端同步
- 每 12 秒检查家庭成员的新修改
- 同时修改时进行三方合并，避免直接覆盖另一位成员的内容
- 最近协作动态与成员列表
- 独立任务详情地址：`/task/任务ID`
- 主页与任务详情采用站内切换，恢复登录会话时不再闪现登录页面
- 默认使用浅色模式；用户仍可手动切换并保存深色偏好
- 日期导航提供“回到今天”，会按设备当前日期跳转并同步切换日历月份
- 浏览器标签页和地址栏使用网站小狗形象图标
- 任务详情内包含“标记完成”和“Delay +1 天”
- 去掉烟花和完成庆祝浮层
- 84 张图片与 4 段宠物视频已拆成独立缓存资源，首页约 464 KB
- PBKDF2-SHA256 密码哈希使用 100000 次迭代，适配 Cloudflare Workers 限制

## 项目结构

```text
public/                     网页和静态资源
  index.html                暑假宝典主页面（不再内嵌大体积媒体）
  assets/pages/             84 张按需加载的 WebP 图片
  assets/pets/              4 段 Fast Start 宠物视频
  cloud-client.js           登录、工作区、同步和独立详情页
  cloud.css                 云协作界面样式
  _redirects                独立任务详情路由
  _headers                  安全响应头
functions/api/[[path]].js   Cloudflare Pages Functions API
migrations/0001_init.sql    D1 数据库迁移
schema.sql                  可在 D1 Console 直接执行的建表 SQL
wrangler.toml               Cloudflare Pages 配置
```

## 一、上传到 GitHub

1. 在 GitHub 新建一个空仓库，例如 `summer-checkin-cloudflare-saas`。
2. 解压本项目 ZIP。
3. 把解压后文件夹里的全部内容上传到仓库根目录。根目录必须能直接看到 `public`、`functions`、`migrations`、`package.json` 和 `wrangler.toml`。
4. 不要只上传 `public/index.html`，否则账号和云端协作 API 不会部署。

也可以在本地使用 Git：

```bash
git init
git add .
git commit -m "Cloudflare SaaS version"
git branch -M main
git remote add origin 你的GitHub仓库地址
git push -u origin main
```

## 二、创建并初始化 Cloudflare D1

1. 登录 Cloudflare，进入 `Storage & databases` → `D1 SQL database`。
2. 点击 `Create database`，名称填写 `summer-checkin-db`。
3. 创建完成后进入该数据库，打开 `Console`。
4. 打开本项目根目录的 `schema.sql`，复制全部内容到 D1 Console 并点击执行。
5. 执行后应看到这些表：`users`、`workspaces`、`workspace_members`、`sessions`、`workspace_states`、`activity_logs`。

## 三、连接 GitHub 并创建 Cloudflare Pages 项目

1. Cloudflare 进入 `Workers & Pages` → `Create application` → `Pages` → `Connect to Git`。
2. 选择刚才的 GitHub 仓库。
3. 构建设置如下：

| 设置项 | 填写内容 |
| --- | --- |
| Production branch | `main` |
| Framework preset | `None` |
| Build command | `npm run build`（也可留空） |
| Build output directory | `public` |
| Root directory | `/` 或留空 |

4. 点击第一次部署。此时静态页面可以上线，但 API 会提示 `D1 binding DB 未配置`，下一步绑定数据库后即可正常注册。

## 四、给 Pages 绑定 D1（最关键）

1. 进入刚创建的 Pages 项目。
2. 打开 `Settings` → `Bindings`。
3. 点击 `Add` → `D1 database`。
4. `Variable name` 必须填写：`DB`。
5. 数据库选择：`summer-checkin-db`。
6. Production 和 Preview 环境都建议绑定同一个测试数据库；正式使用时也可以分别创建数据库。
7. 保存后进入 `Deployments`，点击最新部署右侧菜单，选择 `Retry deployment`。

部署完成后先访问：

```text
https://你的域名/api/health
```

正常结果应包含：

```json
{"ok":true,"service":"summer-checkin-cloudflare-saas","database":"connected"}
```

然后打开网站主页即可注册。

## 五、多人协作方法

1. 第一位家长注册后，会自动创建家庭工作区。
2. 点击页面顶部的“成员与工作区”。
3. 复制 8 位邀请码并发给家人。
4. 家人先注册自己的账号，再进入“成员与工作区”，输入邀请码加入。
5. 所有人进入同一个工作区后，任务与打卡进度会自动同步。

## 注意事项

- D1 绑定名必须是大写 `DB`，写成其他名字会显示“D1 binding DB 未配置”。
- 密码最少 8 位；服务端只保存加盐哈希，不保存明文密码。
- 云端单个工作区数据上限设置为 5 MB。任务图片会进入同步数据，请避免上传大量超大图片。
- 本版本是约 12 秒的近实时同步，不是毫秒级共同编辑。两人同时操作时会自动合并，并在页面顶部显示同步状态。
- 固定课程保持原日期，因此详情页会显示 Delay +1 天按钮，但按钮为禁用状态。
- `index.html` 已从约 16.7 MB 降至约 464 KB；请连同 `public/assets` 一起上传，不能只上传 HTML。
