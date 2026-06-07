const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');

require('dotenv').config();

const bcrypt = require('bcryptjs');
const express = require('express');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const mysql = require('mysql2/promise');

const app = express();

const PORT = Number(process.env.PORT || 3000);
const DB_CONFIG = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  multipleStatements: true
};
const DB_NAME = process.env.DB_NAME || 'media_manager';
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';
const MEDIA_TOKEN_SECRET = process.env.MEDIA_TOKEN_SECRET || 'dev-media-secret';
const STORAGE_ROOT = path.resolve(process.cwd(), process.env.STORAGE_ROOT || 'storage');
const PUBLIC_DIR = path.resolve(process.cwd(), 'public');
const CORS_ALLOW_ORIGINS = String(process.env.CORS_ALLOW_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const MAX_IMAGE_SIZE = 20 * 1024 * 1024;
const MAX_VIDEO_SIZE = 2 * 1024 * 1024 * 1024;
const MAX_CHUNK_SIZE = 10 * 1024 * 1024;
const DEFAULT_CHUNK_SIZE = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_VIDEO_TYPES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/x-msvideo',
  'video/webm'
]);

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_SIZE }
});
const chunkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CHUNK_SIZE }
});

let pool;

app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(PUBLIC_DIR));

function originMatches(pattern, origin) {
  if (pattern === '*') return true;
  if (pattern === origin) return true;
  if (!pattern.includes('*')) return false;

  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(origin);
}

function isCorsOriginAllowed(origin) {
  if (!origin) return true;
  const allowed = CORS_ALLOW_ORIGINS.length
    ? CORS_ALLOW_ORIGINS
    : ['http://localhost:3000', 'http://127.0.0.1:3000'];
  return allowed.some((pattern) => originMatches(pattern, origin));
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowed = isCorsOriginAllowed(origin);

  if (allowed && origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length,Content-Range,Accept-Ranges');
  res.setHeader('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') {
    return res.status(allowed ? 204 : 403).end();
  }

  next();
});

function sendOk(res, data = null, message = '成功') {
  res.json({ code: 200, message, data });
}

function sendError(res, status, message) {
  res.status(status).json({ code: status, message });
}

function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function safeInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sanitizeFileName(fileName) {
  return path.basename(String(fileName || 'upload.bin')).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
}

function extensionFromName(fileName, fallback) {
  const ext = path.extname(fileName || '').toLowerCase();
  return ext || fallback;
}

function storagePath(relativeKey) {
  const resolved = path.resolve(STORAGE_ROOT, relativeKey);
  if (!resolved.startsWith(STORAGE_ROOT)) {
    throw new Error('Invalid storage path');
  }
  return resolved;
}

async function ensureDir(dir) {
  await fs.promises.mkdir(dir, { recursive: true });
}

function signAuthToken(user) {
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      nickname: user.nickname,
      role: user.role
    },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

function signMediaToken(media, userId, scope) {
  return jwt.sign(
    {
      scope,
      mediaId: media.id,
      userId: userId || null
    },
    MEDIA_TOKEN_SECRET,
    { expiresIn: '10m' }
  );
}

function buildUser(row) {
  return {
    id: row.id,
    username: row.username,
    nickname: row.nickname,
    role: row.role
  };
}

async function getUserFromRequest(req) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;

  try {
    const decoded = jwt.verify(match[1], JWT_SECRET);
    const [rows] = await pool.execute(
      'SELECT id, username, nickname, role, status FROM users WHERE id = ? LIMIT 1',
      [decoded.id]
    );
    if (!rows[0] || rows[0].status !== 'normal') return null;
    return buildUser(rows[0]);
  } catch (_error) {
    return null;
  }
}

async function requireAuth(req, res, next) {
  const user = await getUserFromRequest(req);
  if (!user) {
    return sendError(res, 401, '请先登录');
  }
  req.user = user;
  next();
}

async function optionalAuth(req, _res, next) {
  req.user = await getUserFromRequest(req);
  next();
}

function canViewMedia(media, user) {
  if (media.privacy === 'public') return true;
  return Boolean(user && Number(media.user_id) === Number(user.id));
}

function isOwner(media, user) {
  return Boolean(user && Number(media.user_id) === Number(user.id));
}

function normalizeMedia(row, req) {
  const base = {
    id: row.id,
    title: row.title,
    description: row.description,
    type: row.type,
    privacy: row.privacy,
    status: row.status,
    fileSize: Number(row.file_size || 0),
    mimeType: row.mime_type,
    ownerId: row.user_id,
    ownerName: row.nickname || row.username,
    createdAt: row.created_at
  };

  if (row.type === 'image') {
    let previewUrl = `/api/media/${row.id}/preview`;
    if (row.privacy === 'private' && req && req.user && canViewMedia(row, req.user)) {
      previewUrl += `?token=${encodeURIComponent(signMediaToken(row, req.user.id, 'media-preview'))}`;
    }
    base.previewUrl = previewUrl;
  }
  if (row.type === 'video') {
    base.playEndpoint = `/api/media/${row.id}/play`;
  }
  if (req && isOwner(row, req.user)) {
    base.isOwner = true;
  }
  return base;
}

async function findMediaById(id) {
  const [rows] = await pool.execute(
    `SELECT m.*, u.username, u.nickname
     FROM media_assets m
     JOIN users u ON u.id = m.user_id
     WHERE m.id = ?
     LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

async function logAccess(mediaId, userId, req, result) {
  try {
    await pool.execute(
      `INSERT INTO media_access_logs (media_id, user_id, ip, user_agent, result)
       VALUES (?, ?, ?, ?, ?)`,
      [
        mediaId,
        userId || null,
        req.ip || '',
        String(req.headers['user-agent'] || '').slice(0, 255),
        result
      ]
    );
  } catch (_error) {
    // Access logging should not break media access.
  }
}

async function initializeDatabase() {
  await ensureDir(STORAGE_ROOT);

  const bootstrap = await mysql.createConnection(DB_CONFIG);
  await bootstrap.query(
    `CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\`
     DEFAULT CHARACTER SET utf8mb4
     COLLATE utf8mb4_unicode_ci`
  );
  await bootstrap.end();

  pool = mysql.createPool({
    ...DB_CONFIG,
    database: DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    namedPlaceholders: false
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      username VARCHAR(50) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      nickname VARCHAR(50),
      avatar VARCHAR(255),
      role ENUM('user', 'admin') DEFAULT 'user',
      status ENUM('normal', 'disabled') DEFAULT 'normal',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

    CREATE TABLE IF NOT EXISTS media_assets (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      user_id BIGINT NOT NULL,
      title VARCHAR(100),
      description TEXT,
      type ENUM('image', 'video') NOT NULL,
      privacy ENUM('public', 'private') DEFAULT 'private',
      original_key VARCHAR(255),
      cover_key VARCHAR(255),
      hls_key VARCHAR(255),
      file_size BIGINT,
      duration INT,
      mime_type VARCHAR(100),
      width INT,
      height INT,
      status ENUM('uploading', 'uploaded', 'processing', 'normal', 'failed') DEFAULT 'uploading',
      error_message TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_media_user (user_id),
      INDEX idx_media_public (privacy, status, created_at),
      CONSTRAINT fk_media_user FOREIGN KEY (user_id) REFERENCES users(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

    CREATE TABLE IF NOT EXISTS upload_tasks (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      user_id BIGINT NOT NULL,
      media_id BIGINT,
      file_hash VARCHAR(128) NOT NULL,
      file_name VARCHAR(255) NOT NULL,
      file_size BIGINT NOT NULL,
      chunk_size BIGINT NOT NULL,
      total_chunks INT NOT NULL,
      status ENUM('uploading', 'merged', 'failed') DEFAULT 'uploading',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uk_user_hash (user_id, file_hash),
      INDEX idx_task_media (media_id),
      CONSTRAINT fk_upload_task_user FOREIGN KEY (user_id) REFERENCES users(id),
      CONSTRAINT fk_upload_task_media FOREIGN KEY (media_id) REFERENCES media_assets(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

    CREATE TABLE IF NOT EXISTS upload_chunks (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      upload_task_id BIGINT NOT NULL,
      chunk_index INT NOT NULL,
      chunk_key VARCHAR(255) NOT NULL,
      chunk_size BIGINT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uk_task_chunk (upload_task_id, chunk_index),
      CONSTRAINT fk_upload_chunk_task FOREIGN KEY (upload_task_id) REFERENCES upload_tasks(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

    CREATE TABLE IF NOT EXISTS media_access_logs (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      media_id BIGINT NOT NULL,
      user_id BIGINT,
      ip VARCHAR(64),
      user_agent VARCHAR(255),
      result ENUM('allowed', 'denied') NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_access_media (media_id),
      CONSTRAINT fk_log_media FOREIGN KEY (media_id) REFERENCES media_assets(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
}

app.post('/api/auth/register', asyncHandler(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const nickname = String(req.body.nickname || username).trim();

  if (!/^[A-Za-z0-9_]{3,50}$/.test(username)) {
    return sendError(res, 400, '用户名只能包含字母、数字和下划线，长度至少 3 位');
  }
  if (password.length < 6) {
    return sendError(res, 400, '密码长度至少 6 位');
  }

  try {
    const passwordHash = await bcrypt.hash(password, 10);
    await pool.execute(
      'INSERT INTO users (username, password_hash, nickname) VALUES (?, ?, ?)',
      [username, passwordHash, nickname]
    );
    sendOk(res, null, '注册成功');
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') {
      return sendError(res, 409, '用户名已存在');
    }
    throw error;
  }
}));

app.post('/api/auth/login', asyncHandler(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');

  const [rows] = await pool.execute(
    'SELECT id, username, password_hash, nickname, role, status FROM users WHERE username = ? LIMIT 1',
    [username]
  );
  const user = rows[0];
  if (!user || user.status !== 'normal') {
    return sendError(res, 401, '用户名或密码错误');
  }

  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) {
    return sendError(res, 401, '用户名或密码错误');
  }

  const cleanUser = buildUser(user);
  sendOk(res, { token: signAuthToken(cleanUser), user: cleanUser }, '登录成功');
}));

app.get('/api/auth/me', requireAuth, asyncHandler(async (req, res) => {
  sendOk(res, req.user);
}));

app.post('/api/media/upload/image', requireAuth, imageUpload.single('file'), asyncHandler(async (req, res) => {
  const file = req.file;
  const title = String(req.body.title || '').trim() || '未命名图片';
  const description = String(req.body.description || '').trim();
  const privacy = req.body.privacy === 'public' ? 'public' : 'private';

  if (!file) return sendError(res, 400, '请选择图片文件');
  if (!ALLOWED_IMAGE_TYPES.has(file.mimetype)) {
    return sendError(res, 400, '不支持的图片类型');
  }

  const [result] = await pool.execute(
    `INSERT INTO media_assets
      (user_id, title, description, type, privacy, file_size, mime_type, status)
     VALUES (?, ?, ?, 'image', ?, ?, ?, 'uploading')`,
    [req.user.id, title, description, privacy, file.size, file.mimetype]
  );

  const mediaId = result.insertId;
  const ext = extensionFromName(file.originalname, '.jpg');
  const relativeKey = path.join('media', `user_${req.user.id}`, 'images', `${mediaId}_${Date.now()}${ext}`)
    .replace(/\\/g, '/');
  const absolutePath = storagePath(relativeKey);
  await ensureDir(path.dirname(absolutePath));
  await fs.promises.writeFile(absolutePath, file.buffer);

  await pool.execute(
    `UPDATE media_assets
     SET original_key = ?, status = 'normal'
     WHERE id = ? AND user_id = ?`,
    [relativeKey, mediaId, req.user.id]
  );

  sendOk(res, { mediaId }, '图片上传成功');
}));

app.post('/api/upload/init', requireAuth, asyncHandler(async (req, res) => {
  const fileName = sanitizeFileName(req.body.fileName);
  const fileSize = Number(req.body.fileSize || 0);
  const fileHash = String(req.body.fileHash || '').trim();
  const chunkSize = Number(req.body.chunkSize || DEFAULT_CHUNK_SIZE);
  const totalChunks = Number(req.body.totalChunks || 0);
  const title = String(req.body.title || '').trim() || fileName;
  const description = String(req.body.description || '').trim();
  const privacy = req.body.privacy === 'public' ? 'public' : 'private';
  const mimeType = String(req.body.mimeType || 'video/mp4').trim();

  if (!fileHash || fileHash.length > 128) return sendError(res, 400, '文件 Hash 不合法');
  if (!ALLOWED_VIDEO_TYPES.has(mimeType)) return sendError(res, 400, '不支持的视频类型');
  if (!fileSize || fileSize > MAX_VIDEO_SIZE) return sendError(res, 400, '视频大小超出限制');
  if (!chunkSize || chunkSize > MAX_CHUNK_SIZE) return sendError(res, 400, '分片大小超出限制');
  if (!totalChunks || totalChunks !== Math.ceil(fileSize / chunkSize)) {
    return sendError(res, 400, '分片数量不正确');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [existing] = await conn.execute(
      `SELECT t.*, m.status AS media_status
       FROM upload_tasks t
       JOIN media_assets m ON m.id = t.media_id
       WHERE t.user_id = ? AND t.file_hash = ?
       LIMIT 1`,
      [req.user.id, fileHash]
    );

    let uploadTaskId;
    let mediaId;
    if (existing[0]) {
      uploadTaskId = existing[0].id;
      mediaId = existing[0].media_id;
    } else {
      const [mediaResult] = await conn.execute(
        `INSERT INTO media_assets
          (user_id, title, description, type, privacy, file_size, mime_type, status)
         VALUES (?, ?, ?, 'video', ?, ?, ?, 'uploading')`,
        [req.user.id, title, description, privacy, fileSize, mimeType]
      );
      mediaId = mediaResult.insertId;

      const [taskResult] = await conn.execute(
        `INSERT INTO upload_tasks
          (user_id, media_id, file_hash, file_name, file_size, chunk_size, total_chunks)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [req.user.id, mediaId, fileHash, fileName, fileSize, chunkSize, totalChunks]
      );
      uploadTaskId = taskResult.insertId;
    }

    const [chunks] = await conn.execute(
      'SELECT chunk_index FROM upload_chunks WHERE upload_task_id = ? ORDER BY chunk_index ASC',
      [uploadTaskId]
    );

    await conn.commit();
    sendOk(res, {
      uploadTaskId,
      mediaId,
      uploadedChunks: chunks.map((chunk) => chunk.chunk_index)
    });
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}));

app.post('/api/upload/chunk', requireAuth, chunkUpload.single('chunkFile'), asyncHandler(async (req, res) => {
  const uploadTaskId = Number(req.body.uploadTaskId || 0);
  const chunkIndex = Number(req.body.chunkIndex);
  const file = req.file;

  if (!uploadTaskId || !Number.isInteger(chunkIndex) || chunkIndex < 0) {
    return sendError(res, 400, '分片参数不正确');
  }
  if (!file) return sendError(res, 400, '缺少分片文件');

  const [tasks] = await pool.execute(
    'SELECT * FROM upload_tasks WHERE id = ? AND user_id = ? LIMIT 1',
    [uploadTaskId, req.user.id]
  );
  const task = tasks[0];
  if (!task) return sendError(res, 404, '上传任务不存在');
  if (task.status !== 'uploading') return sendError(res, 409, '上传任务已结束');
  if (chunkIndex >= task.total_chunks) return sendError(res, 400, '分片序号超出范围');

  const relativeKey = path.join('chunks', `user_${req.user.id}`, String(uploadTaskId), `chunk_${chunkIndex}`)
    .replace(/\\/g, '/');
  const absolutePath = storagePath(relativeKey);
  await ensureDir(path.dirname(absolutePath));
  await fs.promises.writeFile(absolutePath, file.buffer);

  await pool.execute(
    `INSERT INTO upload_chunks (upload_task_id, chunk_index, chunk_key, chunk_size)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE chunk_key = VALUES(chunk_key), chunk_size = VALUES(chunk_size)`,
    [uploadTaskId, chunkIndex, relativeKey, file.size]
  );

  sendOk(res, null, '分片上传成功');
}));

app.post('/api/upload/complete', requireAuth, asyncHandler(async (req, res) => {
  const uploadTaskId = Number(req.body.uploadTaskId || 0);
  if (!uploadTaskId) return sendError(res, 400, '缺少上传任务 ID');

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [tasks] = await conn.execute(
      `SELECT t.*, m.id AS media_id, m.mime_type
       FROM upload_tasks t
       JOIN media_assets m ON m.id = t.media_id
       WHERE t.id = ? AND t.user_id = ?
       LIMIT 1`,
      [uploadTaskId, req.user.id]
    );
    const task = tasks[0];
    if (!task) {
      await conn.rollback();
      return sendError(res, 404, '上传任务不存在');
    }
    if (task.status === 'merged') {
      await conn.rollback();
      return sendOk(res, { mediaId: task.media_id, status: 'normal' }, '视频已合并');
    }

    const [chunks] = await conn.execute(
      'SELECT chunk_index, chunk_key FROM upload_chunks WHERE upload_task_id = ? ORDER BY chunk_index ASC',
      [uploadTaskId]
    );

    if (chunks.length !== task.total_chunks) {
      await conn.rollback();
      return sendError(res, 400, `分片不完整，已上传 ${chunks.length}/${task.total_chunks}`);
    }

    for (let index = 0; index < task.total_chunks; index += 1) {
      if (chunks[index].chunk_index !== index) {
        await conn.rollback();
        return sendError(res, 400, `缺少分片 ${index}`);
      }
    }

    const ext = extensionFromName(task.file_name, '.mp4');
    const relativeKey = path.join(
      'media',
      `user_${req.user.id}`,
      'videos',
      String(task.media_id),
      `original${ext}`
    ).replace(/\\/g, '/');
    const absolutePath = storagePath(relativeKey);
    await ensureDir(path.dirname(absolutePath));

    const writer = fs.createWriteStream(absolutePath);
    try {
      for (const chunk of chunks) {
        await pipeline(fs.createReadStream(storagePath(chunk.chunk_key)), writer, { end: false });
      }
      await new Promise((resolve, reject) => {
        writer.end(resolve);
        writer.on('error', reject);
      });
    } catch (error) {
      writer.destroy();
      throw error;
    }

    await conn.execute(
      `UPDATE upload_tasks SET status = 'merged' WHERE id = ? AND user_id = ?`,
      [uploadTaskId, req.user.id]
    );
    await conn.execute(
      `UPDATE media_assets
       SET original_key = ?, status = 'normal', error_message = NULL
       WHERE id = ? AND user_id = ?`,
      [relativeKey, task.media_id, req.user.id]
    );

    await conn.commit();
    sendOk(res, { mediaId: task.media_id, status: 'normal' }, '上传完成，当前环境未配置 FFmpeg，已使用原视频播放');
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}));

app.get('/api/media/my', requireAuth, asyncHandler(async (req, res) => {
  const page = safeInt(req.query.page, 1);
  const pageSize = Math.min(safeInt(req.query.pageSize, 12), 50);
  const offset = (page - 1) * pageSize;

  const [items] = await pool.execute(
    `SELECT m.*, u.username, u.nickname
     FROM media_assets m
     JOIN users u ON u.id = m.user_id
     WHERE m.user_id = ?
     ORDER BY m.created_at DESC
     LIMIT ${pageSize} OFFSET ${offset}`,
    [req.user.id]
  );
  const [[count]] = await pool.execute(
    'SELECT COUNT(*) AS total FROM media_assets WHERE user_id = ?',
    [req.user.id]
  );

  sendOk(res, {
    list: items.map((item) => normalizeMedia(item, req)),
    total: count.total
  });
}));

app.get('/api/media/public', optionalAuth, asyncHandler(async (req, res) => {
  const page = safeInt(req.query.page, 1);
  const pageSize = Math.min(safeInt(req.query.pageSize, 12), 50);
  const offset = (page - 1) * pageSize;

  const [items] = await pool.execute(
    `SELECT m.*, u.username, u.nickname
     FROM media_assets m
     JOIN users u ON u.id = m.user_id
     WHERE m.privacy = 'public' AND m.status = 'normal'
     ORDER BY m.created_at DESC
     LIMIT ${pageSize} OFFSET ${offset}`
  );
  const [[count]] = await pool.execute(
    `SELECT COUNT(*) AS total
     FROM media_assets
     WHERE privacy = 'public' AND status = 'normal'`
  );

  sendOk(res, {
    list: items.map((item) => normalizeMedia(item, req)),
    total: count.total
  });
}));

app.get('/api/media/:id', optionalAuth, asyncHandler(async (req, res) => {
  const media = await findMediaById(req.params.id);
  if (!media) return sendError(res, 404, '媒体不存在');
  if (!canViewMedia(media, req.user)) {
    await logAccess(media.id, req.user && req.user.id, req, 'denied');
    return sendError(res, 403, '无权访问该内容');
  }
  await logAccess(media.id, req.user && req.user.id, req, 'allowed');
  sendOk(res, normalizeMedia(media, req));
}));

app.get('/api/media/:id/preview', optionalAuth, asyncHandler(async (req, res) => {
  const media = await findMediaById(req.params.id);
  if (!media) return sendError(res, 404, '媒体不存在');
  if (media.type !== 'image') return sendError(res, 400, '该媒体不是图片');

  let viewer = req.user;
  if (!viewer && req.query.token) {
    try {
      const decoded = jwt.verify(String(req.query.token), MEDIA_TOKEN_SECRET);
      if (decoded.scope === 'media-preview' && Number(decoded.mediaId) === Number(media.id)) {
        viewer = decoded.userId ? { id: decoded.userId } : null;
      }
    } catch (_error) {
      viewer = null;
    }
  }

  if (!canViewMedia(media, viewer)) {
    await logAccess(media.id, viewer && viewer.id, req, 'denied');
    return sendError(res, 403, '无权访问该内容');
  }
  if (!media.original_key) return sendError(res, 404, '图片文件不存在');

  await logAccess(media.id, viewer && viewer.id, req, 'allowed');
  res.setHeader('Cache-Control', 'no-store');
  res.type(media.mime_type || 'application/octet-stream');
  res.sendFile(storagePath(media.original_key));
}));

app.get('/api/media/:id/play', optionalAuth, asyncHandler(async (req, res) => {
  const media = await findMediaById(req.params.id);
  if (!media) return sendError(res, 404, '媒体不存在');
  if (media.type !== 'video') return sendError(res, 400, '该媒体不是视频');
  if (!canViewMedia(media, req.user)) {
    await logAccess(media.id, req.user && req.user.id, req, 'denied');
    return sendError(res, 403, '无权访问该内容');
  }
  if (media.status !== 'normal') return sendError(res, 409, '视频还在处理中');

  const streamToken = signMediaToken(media, req.user && req.user.id, 'media-stream');

  await logAccess(media.id, req.user && req.user.id, req, 'allowed');
  res.setHeader('Cache-Control', 'no-store');
  sendOk(res, { playUrl: `/api/media/${media.id}/stream?token=${encodeURIComponent(streamToken)}` });
}));

app.get('/api/media/:id/stream', asyncHandler(async (req, res) => {
  let decoded;
  try {
    decoded = jwt.verify(String(req.query.token || ''), MEDIA_TOKEN_SECRET);
  } catch (_error) {
    return sendError(res, 401, '播放地址已过期，请重新打开视频');
  }

  const media = await findMediaById(req.params.id);
  if (!media || media.type !== 'video' || media.status !== 'normal') {
    return sendError(res, 404, '视频不存在');
  }
  if (decoded.scope !== 'media-stream' || Number(decoded.mediaId) !== Number(media.id)) {
    return sendError(res, 403, '播放令牌不匹配');
  }

  const viewer = decoded.userId ? { id: decoded.userId } : null;
  if (!canViewMedia(media, viewer)) {
    return sendError(res, 403, '无权访问该内容');
  }
  if (!media.original_key) return sendError(res, 404, '视频文件不存在');

  const absolutePath = storagePath(media.original_key);
  const stat = await fs.promises.stat(absolutePath);
  const range = req.headers.range;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', media.mime_type || 'video/mp4');

  if (!range) {
    res.setHeader('Content-Length', stat.size);
    return fs.createReadStream(absolutePath).pipe(res);
  }

  const [startText, endText] = range.replace(/bytes=/, '').split('-');
  const start = Number.parseInt(startText, 10);
  const end = endText ? Number.parseInt(endText, 10) : stat.size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
    res.setHeader('Content-Range', `bytes */${stat.size}`);
    return res.status(416).end();
  }

  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
  res.setHeader('Content-Length', end - start + 1);
  fs.createReadStream(absolutePath, { start, end }).pipe(res);
}));

app.patch('/api/media/:id/privacy', requireAuth, asyncHandler(async (req, res) => {
  const privacy = req.body.privacy === 'public' ? 'public' : req.body.privacy === 'private' ? 'private' : null;
  if (!privacy) return sendError(res, 400, '隐私状态不正确');

  const media = await findMediaById(req.params.id);
  if (!media) return sendError(res, 404, '媒体不存在');
  if (!isOwner(media, req.user)) return sendError(res, 403, '只能修改自己的媒体');

  await pool.execute('UPDATE media_assets SET privacy = ? WHERE id = ?', [privacy, media.id]);
  sendOk(res, null, '隐私状态修改成功');
}));

app.delete('/api/media/:id', requireAuth, asyncHandler(async (req, res) => {
  const media = await findMediaById(req.params.id);
  if (!media) return sendError(res, 404, '媒体不存在');
  if (!isOwner(media, req.user)) return sendError(res, 403, '只能删除自己的媒体');

  await pool.execute('DELETE FROM upload_chunks WHERE upload_task_id IN (SELECT id FROM upload_tasks WHERE media_id = ?)', [media.id]);
  await pool.execute('DELETE FROM upload_tasks WHERE media_id = ?', [media.id]);
  await pool.execute('DELETE FROM media_access_logs WHERE media_id = ?', [media.id]);
  await pool.execute('DELETE FROM media_assets WHERE id = ?', [media.id]);

  if (media.original_key) {
    try {
      await fs.promises.unlink(storagePath(media.original_key));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  sendOk(res, null, '删除成功');
}));

app.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError) {
    return sendError(res, 400, error.code === 'LIMIT_FILE_SIZE' ? '文件过大' : error.message);
  }
  console.error(error);
  sendError(res, 500, '服务器内部错误');
});

initializeDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Media manager is running at http://localhost:${PORT}`);
    });
  })
  .catch((error) => {
    console.error('Failed to start application:', error.message);
    process.exit(1);
  });
