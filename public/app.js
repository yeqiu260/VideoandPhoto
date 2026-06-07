const state = {
  token: localStorage.getItem('token') || '',
  user: null,
  currentPreviewId: null
};

const API_BASE = String(window.MEDIA_API_BASE || '').replace(/\/$/, '');

const els = {
  currentUser: document.querySelector('#currentUser'),
  logoutBtn: document.querySelector('#logoutBtn'),
  authPanel: document.querySelector('#authPanel'),
  loginForm: document.querySelector('#loginForm'),
  registerForm: document.querySelector('#registerForm'),
  uploadForm: document.querySelector('#uploadForm'),
  fileName: document.querySelector('#fileName'),
  progressBar: document.querySelector('#progressBar'),
  uploadStatus: document.querySelector('#uploadStatus'),
  myList: document.querySelector('#myList'),
  publicList: document.querySelector('#publicList'),
  refreshMy: document.querySelector('#refreshMy'),
  refreshPublic: document.querySelector('#refreshPublic'),
  toast: document.querySelector('#toast'),
  playerEmpty: document.querySelector('#playerEmpty'),
  imagePreview: document.querySelector('#imagePreview'),
  videoPreview: document.querySelector('#videoPreview'),
  mediaDetail: document.querySelector('#mediaDetail')
};

const CHUNK_SIZE = 5 * 1024 * 1024;

function apiUrl(path) {
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_BASE}${path}`;
}

function mediaUrl(path) {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_BASE}${path}`;
}

function authHeaders() {
  return state.token ? { Authorization: `Bearer ${state.token}` } : {};
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}), ...authHeaders() };
  const response = await fetch(apiUrl(path), { ...options, headers });
  const payload = await response.json().catch(() => ({ message: '请求失败' }));
  if (!response.ok || payload.code >= 400) {
    throw new Error(payload.message || '请求失败');
  }
  return payload.data;
}

function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  window.clearTimeout(toast.timer);
  toast.timer = window.setTimeout(() => els.toast.classList.add('hidden'), 2600);
}

function setProgress(percent, message) {
  els.progressBar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  els.uploadStatus.textContent = message;
}

function setBusy(form, busy) {
  for (const item of form.querySelectorAll('button, input, textarea, select')) {
    item.disabled = busy;
  }
}

function clearPreview() {
  state.currentPreviewId = null;
  els.videoPreview.pause();
  els.videoPreview.removeAttribute('src');
  els.videoPreview.load();
  els.videoPreview.classList.add('hidden');
  els.imagePreview.removeAttribute('src');
  els.imagePreview.classList.add('hidden');
  els.mediaDetail.innerHTML = '';
  els.playerEmpty.classList.remove('hidden');
}

function updateSession() {
  if (state.user) {
    els.currentUser.textContent = `${state.user.nickname || state.user.username}`;
    els.logoutBtn.classList.remove('hidden');
    els.authPanel.classList.add('hidden');
  } else {
    els.currentUser.textContent = '未登录';
    els.logoutBtn.classList.add('hidden');
    els.authPanel.classList.remove('hidden');
  }
}

async function loadMe() {
  if (!state.token) {
    updateSession();
    return;
  }
  try {
    state.user = await api('/api/auth/me');
  } catch (_error) {
    state.token = '';
    state.user = null;
    localStorage.removeItem('token');
  }
  updateSession();
}

async function digestTextAndChunks(text, chunks) {
  const encoder = new TextEncoder();
  const parts = [encoder.encode(text)];
  for (const chunk of chunks) {
    parts.push(new Uint8Array(await chunk.arrayBuffer()));
  }
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  const hash = await crypto.subtle.digest('SHA-256', merged);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function fileFingerprint(file) {
  const sampleSize = Math.min(1024 * 1024, file.size);
  const first = file.slice(0, sampleSize);
  const last = file.slice(Math.max(0, file.size - sampleSize), file.size);
  const text = `${file.name}:${file.size}:${file.lastModified}:${file.type}`;
  return digestTextAndChunks(text, [first, last]);
}

function formatSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = Number(bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

async function uploadImage(file, fields) {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('title', fields.title);
  formData.append('description', fields.description);
  formData.append('privacy', fields.privacy);

  const xhr = new XMLHttpRequest();
  await new Promise((resolve, reject) => {
    xhr.open('POST', apiUrl('/api/media/upload/image'));
    xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) {
        setProgress((event.loaded / event.total) * 100, `图片上传中 ${Math.round((event.loaded / event.total) * 100)}%`);
      }
    });
    xhr.addEventListener('load', () => {
      const payload = JSON.parse(xhr.responseText || '{}');
      if (xhr.status >= 400 || payload.code >= 400) {
        reject(new Error(payload.message || '图片上传失败'));
      } else {
        resolve(payload);
      }
    });
    xhr.addEventListener('error', () => reject(new Error('网络错误')));
    xhr.send(formData);
  });
}

async function uploadVideo(file, fields) {
  setProgress(2, '正在计算文件指纹');
  const fileHash = await fileFingerprint(file);
  const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

  const init = await api('/api/upload/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: file.name,
      fileSize: file.size,
      fileHash,
      chunkSize: CHUNK_SIZE,
      totalChunks,
      title: fields.title || file.name,
      description: fields.description,
      privacy: fields.privacy,
      mimeType: file.type || 'video/mp4'
    })
  });

  const uploaded = new Set(init.uploadedChunks || []);
  for (let index = 0; index < totalChunks; index += 1) {
    if (uploaded.has(index)) {
      setProgress((index / totalChunks) * 95, `跳过已上传分片 ${index + 1}/${totalChunks}`);
      continue;
    }

    const start = index * CHUNK_SIZE;
    const chunk = file.slice(start, Math.min(start + CHUNK_SIZE, file.size));
    const formData = new FormData();
    formData.append('uploadTaskId', init.uploadTaskId);
    formData.append('chunkIndex', index);
    formData.append('chunkFile', chunk, `${file.name}.part${index}`);

    await fetch(apiUrl('/api/upload/chunk'), {
      method: 'POST',
      headers: authHeaders(),
      body: formData
    }).then(async (response) => {
      const payload = await response.json();
      if (!response.ok || payload.code >= 400) throw new Error(payload.message || '分片上传失败');
    });

    setProgress(((index + 1) / totalChunks) * 95, `上传分片 ${index + 1}/${totalChunks}`);
  }

  setProgress(97, '正在合并分片');
  await api('/api/upload/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadTaskId: init.uploadTaskId })
  });
}

function cardTemplate(item) {
  const thumb = item.type === 'image'
    ? `<img src="${mediaUrl(item.previewUrl)}" alt="">`
    : `<span>视频</span>`;
  const privacyClass = item.privacy === 'public' ? 'public' : 'private';
  const privacyText = item.privacy === 'public' ? '公开' : '私密';
  return `
    <article class="media-card" data-id="${item.id}">
      <div class="thumb">${thumb}</div>
      <p class="card-title" title="${item.title || ''}">${item.title || '未命名'}</p>
      <p class="meta">${item.ownerName || ''} · ${formatSize(item.fileSize)}</p>
      <div class="badges">
        <span class="badge">${item.type === 'video' ? '视频' : '图片'}</span>
        <span class="badge ${privacyClass}">${privacyText}</span>
        <span class="badge">${item.status}</span>
      </div>
      <div class="actions">
        <button data-action="preview" type="button">预览</button>
        ${item.isOwner ? `<button class="ghost" data-action="privacy" type="button">${item.privacy === 'public' ? '设为私密' : '设为公开'}</button>` : ''}
        ${item.isOwner ? '<button class="ghost" data-action="delete" type="button">删除</button>' : ''}
      </div>
    </article>
  `;
}

function renderList(container, items) {
  if (!items.length) {
    container.innerHTML = '<div class="empty">暂无内容</div>';
    return;
  }
  container.innerHTML = items.map(cardTemplate).join('');
}

async function loadMyMedia() {
  if (!state.token) {
    renderList(els.myList, []);
    toast('请先登录');
    return;
  }
  const data = await api('/api/media/my?page=1&pageSize=30');
  renderList(els.myList, data.list || []);
}

async function loadPublicMedia() {
  const data = await api('/api/media/public?page=1&pageSize=30');
  renderList(els.publicList, data.list || []);
}

function showDetail(item) {
  els.playerEmpty.classList.add('hidden');
  els.mediaDetail.innerHTML = `
    <strong>${item.title || '未命名'}</strong><br>
    ${item.description || ''}<br>
    ${item.ownerName || ''} · ${item.privacy === 'public' ? '公开' : '私密'}
  `;
}

async function previewMedia(id) {
  clearPreview();
  const item = await api(`/api/media/${id}`);
  state.currentPreviewId = Number(item.id);
  showDetail(item);

  if (item.type === 'image') {
    els.imagePreview.src = mediaUrl(item.previewUrl);
    els.imagePreview.classList.remove('hidden');
    return;
  }

  const play = await api(item.playEndpoint);
  els.videoPreview.src = mediaUrl(play.playUrl);
  els.videoPreview.classList.remove('hidden');
  els.videoPreview.load();
}

async function updatePrivacy(id) {
  const item = await api(`/api/media/${id}`);
  await api(`/api/media/${id}/privacy`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ privacy: item.privacy === 'public' ? 'private' : 'public' })
  });
  toast('隐私状态已更新');
  await loadMyMedia();
  await loadPublicMedia();
}

async function deleteMedia(id) {
  if (!confirm('确定删除这个媒体吗？')) return;
  const deletingCurrentPreview = state.currentPreviewId === Number(id);
  if (deletingCurrentPreview) {
    clearPreview();
  }
  await api(`/api/media/${id}`, { method: 'DELETE' });
  if (deletingCurrentPreview) {
    clearPreview();
  }
  toast('已删除');
  await loadMyMedia();
  await loadPublicMedia();
}

function bindList(container) {
  container.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const card = button.closest('.media-card');
    const id = card.dataset.id;

    try {
      if (button.dataset.action === 'preview') await previewMedia(id);
      if (button.dataset.action === 'privacy') await updatePrivacy(id);
      if (button.dataset.action === 'delete') await deleteMedia(id);
    } catch (error) {
      toast(error.message);
    }
  });
}

document.querySelectorAll('[data-auth-tab]').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('[data-auth-tab]').forEach((item) => item.classList.remove('active'));
    button.classList.add('active');
    const mode = button.dataset.authTab;
    els.loginForm.classList.toggle('hidden', mode !== 'login');
    els.registerForm.classList.toggle('hidden', mode !== 'register');
  });
});

document.querySelectorAll('[data-view]').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('[data-view]').forEach((item) => item.classList.remove('active'));
    document.querySelectorAll('.view').forEach((item) => item.classList.add('hidden'));
    button.classList.add('active');
    document.querySelector(`#${button.dataset.view}`).classList.remove('hidden');
    if (button.dataset.view === 'myView') loadMyMedia().catch((error) => toast(error.message));
    if (button.dataset.view === 'publicView') loadPublicMedia().catch((error) => toast(error.message));
  });
});

els.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(els.loginForm);
  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: form.get('username'),
        password: form.get('password')
      })
    });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem('token', data.token);
    updateSession();
    toast('登录成功');
    await loadMyMedia();
  } catch (error) {
    toast(error.message);
  }
});

els.registerForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(els.registerForm);
  try {
    await api('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: form.get('username'),
        nickname: form.get('nickname'),
        password: form.get('password')
      })
    });
    toast('注册成功，请登录');
  } catch (error) {
    toast(error.message);
  }
});

els.logoutBtn.addEventListener('click', () => {
  state.token = '';
  state.user = null;
  localStorage.removeItem('token');
  updateSession();
});

els.uploadForm.file.addEventListener('change', () => {
  const file = els.uploadForm.file.files[0];
  els.fileName.textContent = file ? `${file.name} · ${formatSize(file.size)}` : '选择文件';
});

els.uploadForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!state.token) {
    toast('请先登录');
    return;
  }
  const file = els.uploadForm.file.files[0];
  if (!file) {
    toast('请选择文件');
    return;
  }

  const form = new FormData(els.uploadForm);
  const fields = {
    title: String(form.get('title') || file.name),
    description: String(form.get('description') || ''),
    privacy: String(form.get('privacy') || 'private')
  };

  setBusy(els.uploadForm, true);
  try {
    if (file.type.startsWith('image/')) {
      await uploadImage(file, fields);
    } else if (file.type.startsWith('video/')) {
      await uploadVideo(file, fields);
    } else {
      throw new Error('只支持图片或视频');
    }

    setProgress(100, '上传完成');
    toast('上传完成');
    els.uploadForm.reset();
    els.fileName.textContent = '选择文件';
    await loadMyMedia();
    await loadPublicMedia();
  } catch (error) {
    toast(error.message);
    setProgress(0, error.message);
  } finally {
    setBusy(els.uploadForm, false);
  }
});

els.refreshMy.addEventListener('click', () => loadMyMedia().catch((error) => toast(error.message)));
els.refreshPublic.addEventListener('click', () => loadPublicMedia().catch((error) => toast(error.message)));
bindList(els.myList);
bindList(els.publicList);

loadMe().then(() => {
  loadPublicMedia().catch((error) => toast(error.message));
});
