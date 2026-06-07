# 部署说明：Vercel 前端 + 独立后端/存储

这个项目可以按下面方式部署：

```text
Vercel：只放前端页面 public/
后端服务器：运行 Node API、MySQL、storage 文件目录
手机：访问 Vercel 页面，视频实际从后端服务器读取
```

## 1. 关键限制

Vercel 不能长期保存你上传的视频，所以视频必须存到后端服务器的 `storage/`，或者后续改成对象存储。

如果 Vercel 前端是 `https://xxx.vercel.app`，后端 API 也必须是 HTTPS，例如：

```text
https://api.your-domain.com
```

不要让 Vercel 页面调用 `http://服务器IP:3000`，浏览器会因为 mixed content 拦截上传和播放请求。

## 2. 后端服务器部署

服务器建议使用 Ubuntu，安装：

```bash
Node.js 20+
MySQL 8
PM2
Nginx
```

上传项目代码后，在项目目录执行：

```bash
npm install
cp .env.example .env
```

编辑 `.env`：

```text
PORT=3000
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=root
DB_PASSWORD=你的服务器MySQL密码
DB_NAME=media_manager
JWT_SECRET=换成一串长随机字符
MEDIA_TOKEN_SECRET=再换成另一串长随机字符
STORAGE_ROOT=storage
CORS_ALLOW_ORIGINS=https://你的vercel项目.vercel.app
```

启动后端：

```bash
npm run check
pm2 start ecosystem.config.cjs
pm2 save
```

## 3. Nginx 和 HTTPS

参考：

```text
deploy/nginx.backend.example.conf
```

把 `api.your-domain.com` 改成你的后端域名，然后用 Certbot 配 HTTPS。

## 4. Vercel 前端部署

前端只需要部署 `public/` 目录。

本仓库已经包含 `vercel.json`，会让 Vercel 只发布 `public/` 静态前端，不会运行 `src/app.js` 后端服务。

部署前把 `public/config.js` 改成：

```js
window.MEDIA_API_BASE = "https://api.your-domain.com";
```

然后把 `public/` 作为静态站点部署到 Vercel。

如果 Vercel 控制台里手动配置过项目，建议保持：

```text
Framework Preset: Other
Build Command: 空
Output Directory: public
```

## 5. 迁移以前上传的视频

如果你想在线上继续看本地以前上传的视频，需要同时迁移两部分：

```text
1. MySQL 数据库 media_manager
2. 项目里的 storage/ 目录
```

本机导出数据库：

```bash
mysqldump -uroot -p media_manager > media_manager.sql
```

把 `media_manager.sql` 和 `storage/` 上传到服务器。

服务器导入数据库：

```bash
mysql -uroot -p media_manager < media_manager.sql
```

`storage/` 的相对路径要和 `.env` 里的 `STORAGE_ROOT=storage` 对应，否则数据库里的文件路径找不到真实文件。

## 6. 更简单的选择

如果你只是一个人用，最省事的线上部署其实是：

```text
前端、后端、MySQL、storage 全部放同一台 VPS
```

这样不需要 Vercel，也不会遇到跨域和 mixed content 问题。
