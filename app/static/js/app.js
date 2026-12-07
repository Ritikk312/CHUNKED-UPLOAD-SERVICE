/* ChunkUpload UI: queue, protocol trace, chunk inspector, sharing and control surfaces. */
(function () {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const text = (value) => String(value == null ? '' : value);
  const sizeText = (bytes) => {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = n / 1024, index = 0;
    while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
    return value.toFixed(value < 10 ? 1 : 0) + ' ' + units[index];
  };
  const apiBase = () => (window.StorageService && StorageService.getServerUrl()) || '';
  const safeDate = (value) => value ? new Date(value).toLocaleString() : '—';
  const absoluteUrl = (url) => { try { return new URL(url, location.origin).href; } catch (_) { return ''; } };
  const validSameOriginUrl = (url) => {
    try { const parsed = new URL(url, location.origin); return parsed.origin === location.origin ? parsed : null; }
    catch (_) { return null; }
  };
  const icon = (name) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.classList.add('icon'); svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + name); svg.appendChild(use); return svg;
  };
  const fileIcon = (name) => {
    const extension = String(name || '').split('.').pop().toLowerCase();
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg'].includes(extension)) return 'image';
    if (['mp4', 'mov', 'webm', 'mp3', 'wav', 'm4a'].includes(extension)) return 'video';
    if (['js', 'ts', 'py', 'json', 'html', 'css', 'md'].includes(extension)) return 'code';
    return 'file';
  };

  const App = {
    queue: null,
    selectedItem: null,
    progress: new Map(),
    chunkMetrics: new Map(),
    throughput: [],
    eventLog: [],
    retryCount: 0,
    latencyValues: [],
    adminToken: '',
    adminAuthed: false,
    activeScreen: 'upload',
    pendingResume: null,
    shareItem: null,
    shareData: null,
    benchResults: [],
    benchRunning: false,
    commandIndex: 0,
    storageMode: 'local',
    serviceStatus: 'checking',
    adminUploads: [],
    labHistory: [],

    init() {
      this.adminToken = sessionStorage.getItem('relay-admin-token') || '';
      this.queue = new UploadQueue(this.getUploadOptions());
      this.bindQueue();
      this.bindNavigation();
      this.bindFilePicker();
      this.bindControls();
      this.bindDialogs();
      this.bindChaosLab();
      this.bindChunkMap();
      this.bindDashboard();
      this.updateThemeButton();
      try { this.labHistory = JSON.parse(localStorage.getItem('chunkupload-lab-history') || '[]'); }
      catch (_) { this.labHistory = []; }
      this.renderLabHistory();
      this.renderQueue();
      this.renderHistory();
      if (this.queue.restore) {
        this.queue.restore().then((missing) => {
          if (missing && missing.length) this.updateResumeBanner(missing[0]);
          else byId('resume-banner').classList.add('hidden');
          this.renderQueue();
        }).catch(() => this.updateResumeBanner());
      } else this.updateResumeBanner();
      this.checkHealth();
      window.setInterval(() => { if (!document.hidden) this.checkHealth(); }, 30000);
      this.drawChart();
      this.drawChunkMap();
      this.showScreen((location.hash || '#upload').slice(1), false);
      if (this.adminToken) this.verifyAdminToken(this.adminToken, false);
      window.addEventListener('resize', () => this.drawChunkMap());
    },

    getUploadOptions() {
      const sizeValue = byId('chunk-size-select').value;
      const adaptive = sizeValue === 'adaptive';
      return {
        concurrency: Number(byId('concurrency-select').value) || 4,
        chunkSizeBytes: adaptive ? 2 * 1024 * 1024 : Number(sizeValue),
        adaptive: adaptive,
        encrypt: !!(byId('encrypt-toggle') && byId('encrypt-toggle').checked)
      };
    },
    updateQueueOptions() {
      const options = this.getUploadOptions();
      this.queue.options = { ...this.queue.options, ...options };
      for (const item of this.queue.items) {
        if (!item.uploader.uploadId) item.uploader.options = { ...item.uploader.options, ...options };
      }
    },

    bindQueue() {
      const refresh = (event) => {
        const item = event && event.item;
        if (item && !this.selectedItem) this.selectedItem = item;
        this.renderQueue();
        this.refreshChaosSessions();
        this.drawChunkMap();
      };
      this.queue.on('itemAdded', refresh);
      this.queue.on('itemState', (event) => {
        refresh(event);
        if (event && event.state === 'complete') this.toast('Transfer verified', 'success');
      });
      this.queue.on('itemProgress', (event) => {
        if (event && event.item) {
          this.progress.set(event.item.id, event);
          if (event.phase === 'retrying') this.retryCount++;
          if (this.selectedItem && this.selectedItem.id === event.item.id) {
            this.updateMetrics(event);
            this.drawChunkMap();
          }
        }
        this.renderQueue();
      });
      this.queue.on('itemComplete', (event) => {
        refresh(event);
        if (event && event.item) {
          this.selectedItem = event.item;
          this.renderQueue();
          this.drawChunkMap();
          this.showShare(event.item, event);
          this.renderHistory();
          this.toast(text(event.item.file.name) + ' is ready to share', 'success');
        }
      });
      this.queue.on('itemError', (event) => {
        refresh(event);
        this.toast((event && (event.message || (event.error && event.error.message))) || 'Transfer failed', 'error');
      });
      this.queue.on('telemetry', (event) => this.addProtocolEvent(event));
      this.queue.on('chunkMetric', (event) => this.handleChunkMetric(event));
    },

    bindNavigation() {
      document.querySelectorAll('[data-screen]').forEach((button) => button.addEventListener('click', (event) => {
        event.preventDefault();
        this.showScreen(button.dataset.screen);
      }));
      byId('theme-toggle').addEventListener('click', () => this.toggleTheme());
      byId('sidebar-toggle').addEventListener('click', () => {
        const collapsed = document.body.classList.toggle('sidebar-collapsed');
        byId('sidebar-toggle').setAttribute('aria-expanded', String(!collapsed));
        byId('sidebar-toggle').setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
        localStorage.setItem('chunkupload-sidebar-collapsed', collapsed ? '1' : '0');
      });
      if (localStorage.getItem('chunkupload-sidebar-collapsed') === '1') {
        document.body.classList.add('sidebar-collapsed');
        byId('sidebar-toggle').setAttribute('aria-expanded', 'false');
      }
      byId('mobile-menu-toggle').addEventListener('click', () => this.setMobileMenu(!document.body.classList.contains('sidebar-open')));
      byId('sidebar-scrim').addEventListener('click', () => this.setMobileMenu(false));
      byId('role-user').addEventListener('click', () => { if (this.adminAuthed) this.signOutAdmin(); else this.showScreen('upload'); });
      byId('role-admin').addEventListener('click', () => this.adminAuthed ? this.showScreen('all-uploads') : this.openAdminDialog());
      byId('command-trigger').addEventListener('click', () => this.openCommands());
      document.addEventListener('keydown', (event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
          event.preventDefault(); this.openCommands(); return;
        }
        if (event.key === ' ' && !this.isTyping(event.target) && !this.dialogOpen()) {
          if (this.queue.items.some((item) => ['uploading', 'retrying'].includes(item.uploader.state))) {
            event.preventDefault(); this.queue.pauseAll(); this.toast('All transfers paused');
          } else if (this.queue.items.some((item) => item.uploader.state === 'paused')) {
            event.preventDefault(); this.queue.resumeAll(); this.toast('Resuming transfers');
          }
        }
      });
      window.addEventListener('hashchange', () => this.showScreen((location.hash || '#upload').slice(1), false));
    },
    setMobileMenu(open) {
      document.body.classList.toggle('sidebar-open', open);
      byId('mobile-menu-toggle').setAttribute('aria-expanded', String(open));
      byId('mobile-menu-toggle').setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
    },
    bindDashboard() {
      ['history-search', 'history-status', 'history-sort'].forEach((id) => byId(id).addEventListener('input', () => this.renderHistory()));
      byId('admin-search').addEventListener('input', () => this.renderAdminUploads());
      byId('upload-another').addEventListener('click', () => { byId('file-input').click(); });
    },

    showScreen(screen, updateHash = true) {
      if (!['upload', 'my-uploads', 'all-uploads', 'test-lab', 'about'].includes(screen)) screen = 'upload';
      this.activeScreen = screen;
      document.querySelectorAll('.app-screen').forEach((element) => element.classList.toggle('hidden', element.id !== 'screen-' + screen));
      document.querySelectorAll('.main-nav [data-screen]').forEach((button) => {
        const selected = button.dataset.screen === screen;
        button.classList.toggle('is-active', selected);
        if (selected) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
      });
      if (updateHash) history.replaceState(null, '', '#' + screen);
      if (screen === 'my-uploads') this.renderHistory();
      if (screen === 'all-uploads') this.loadAdminUploads();
      if (screen === 'test-lab') this.refreshChaosSessions();
      this.setMobileMenu(false);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    },

    isTyping(target) {
      return target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);
    },
    dialogOpen() { return !!document.querySelector('dialog[open]'); },
    toggleTheme() {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      localStorage.setItem('chunkupload-theme', next);
      this.updateThemeButton(); this.drawChunkMap();
    },
    updateThemeButton() {
      const dark = document.documentElement.dataset.theme === 'dark';
      byId('theme-toggle').replaceChildren(icon(dark ? 'sun' : 'moon'));
      byId('theme-toggle').setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
    },

    bindFilePicker() {
      const input = byId('file-input'), folder = byId('folder-input'), drop = byId('dropzone');
      byId('pick-files').addEventListener('click', () => this.pickFilesWithHandle(input));
      byId('pick-folder').addEventListener('click', () => this.pickFolderWithHandle(folder));
      drop.addEventListener('click', () => this.pickFilesWithHandle(input));
      drop.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.pickFilesWithHandle(input); }
      });
      ['dragenter', 'dragover'].forEach((name) => drop.addEventListener(name, (event) => {
        event.preventDefault(); drop.classList.add('is-dragover');
      }));
      ['dragleave', 'dragend'].forEach((name) => drop.addEventListener(name, () => drop.classList.remove('is-dragover')));
      drop.addEventListener('drop', async (event) => {
        event.preventDefault(); drop.classList.remove('is-dragover');
        const files = await this.filesFromDrop(event.dataTransfer);
        this.addFiles(files);
      });
      input.addEventListener('change', () => { this.addFiles(Array.from(input.files)); input.value = ''; });
      folder.addEventListener('change', () => { this.addFiles(Array.from(folder.files)); folder.value = ''; });
      byId('resume-banner-action').addEventListener('click', () => this.openResumeDialog());
      byId('resume-banner-close').addEventListener('click', () => byId('resume-banner').classList.add('hidden'));
      byId('resume-choose-file').addEventListener('click', () => {
        byId('resume-dialog').close(); input.click();
      });
      [byId('chunk-size-select'), byId('concurrency-select'), byId('encrypt-toggle')].forEach((select) => select.addEventListener('change', () => {
        this.updateQueueOptions();
        const chosen = Number(byId('chunk-size-select').value);
        if (this.serviceStatus === 'ok') byId('transfer-hint').textContent = chosen > 4 * 1024 * 1024 ? 'Larger parts require direct object storage. Proxy mode is capped at 4 MB.' : 'Proxy uploads use server-safe chunks. Direct object storage supports larger parts.';
      }));
    },

    async filesFromDrop(transfer) {
      if (!transfer || !transfer.items) return Array.from((transfer && transfer.files) || []);
      const entries = Array.from(transfer.items).map((item) => item.webkitGetAsEntry && item.webkitGetAsEntry()).filter(Boolean);
      if (!entries.some((entry) => entry.isDirectory)) return Array.from(transfer.files || []);
      const output = [];
      const walk = async (entry) => {
        if (entry.isFile) {
          try { output.push(await new Promise((resolve, reject) => entry.file(resolve, reject))); } catch (_) {}
          return;
        }
        if (!entry.isDirectory) return;
        const reader = entry.createReader();
        while (true) {
          const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
          if (!batch.length) break;
          for (const child of batch) await walk(child);
        }
      };
      for (const entry of entries) await walk(entry);
      return output;
    },
    async pickFilesWithHandle(fallback) {
      if (!window.showOpenFilePicker || !this.queue.addFileHandles) { fallback.click(); return; }
      try {
        const handles = await window.showOpenFilePicker({ multiple: true });
        const added = await this.addHandles(handles);
        if (added.length) { this.selectedItem = added[0]; this.renderQueue(); this.drawChunkMap(); this.toast(added.length + ' files added', 'success'); }
      } catch (error) { if (error.name !== 'AbortError') fallback.click(); }
    },
    async pickFolderWithHandle(fallback) {
      if (!window.showDirectoryPicker || !this.queue.addFileHandles) { fallback.click(); return; }
      try {
        const directory = await window.showDirectoryPicker(), handles = [];
        const walk = async (folderHandle) => {
          for await (const handle of folderHandle.values()) {
            if (handle.kind === 'file') handles.push(handle);
            else if (handle.kind === 'directory') await walk(handle);
          }
        };
        await walk(directory);
        const added = await this.addHandles(handles);
        if (added.length) { this.selectedItem = added[0]; this.renderQueue(); this.drawChunkMap(); this.toast(added.length + ' files added', 'success'); }
      } catch (error) { if (error.name !== 'AbortError') fallback.click(); }
    },

    async addFiles(files) {
      const list = Array.from(files || []).filter((file) => file && file.size > 0);
      if (!list.length) { this.toast('Choose a non-empty file', 'error'); return []; }
      if (this.pendingResume) {
        const expected = this.pendingResume;
        const match = list.find((file) => {
          if (window.StorageService && StorageService.compareFileFingerprint) return StorageService.compareFileFingerprint(expected, file).matches;
          return file.name === expected.fileName && file.size === expected.size && (!expected.lastModified || file.lastModified === expected.lastModified);
        });
        if (!match) {
          const chosen = list[0];
          byId('resume-mismatch').textContent = 'Expected: ' + (expected.relativePath || expected.fileName) + ' · ' + sizeText(expected.size) + ' · modified ' + safeDate(expected.lastModified) + '. Selected: ' + (chosen.webkitRelativePath || chosen.name) + ' · ' + sizeText(chosen.size) + ' · modified ' + safeDate(chosen.lastModified) + '.';
          byId('resume-mismatch').classList.remove('hidden');
          this.openResumeDialog();
          return [];
        }
        this.pendingResume = null;
        byId('resume-banner').classList.add('hidden');
      }
      this.updateQueueOptions();
      try {
        const added = await Promise.resolve(this.queue.addFiles(list));
        if (added && added.length) this.selectedItem = added[0];
        this.renderQueue(); this.drawChunkMap();
        this.toast(list.length + (list.length === 1 ? ' file added' : ' files added'), 'success');
        return added || [];
      } catch (error) { this.toast(error.message || 'Could not add files', 'error'); return []; }
    },
    async addHandles(handles) {
      this.updateQueueOptions();
      if (!this.pendingResume) return this.queue.addFileHandles(handles);
      const files = await Promise.all(handles.map((handle) => handle.getFile()));
      const added = await this.addFiles(files);
      if (added.length && window.StorageService && StorageService.saveFileHandle) {
        for (let i = 0; i < handles.length; i++) {
          await StorageService.saveFileHandle(StorageService.getFileFingerprint(files[i]), handles[i]);
        }
      }
      return added;
    },

    bindControls() {
      byId('start-all').addEventListener('click', () => this.queue.startAll().catch((error) => this.toast(error.message, 'error')));
      byId('pause-all').addEventListener('click', () => this.queue.pauseAll());
      byId('resume-all').addEventListener('click', () => this.queue.resumeAll());
      byId('cancel-all').addEventListener('click', () => this.confirm('Cancel all unfinished transfers?', () => this.queue.cancelAll()));
      byId('clear-events').addEventListener('click', () => { this.eventLog = []; this.renderProtocol(); });
      byId('copy-share-link').addEventListener('click', () => this.copyShareLink());
      byId('refresh-share-link').addEventListener('click', () => this.refreshShareLink());
      byId('admin-auth-button').addEventListener('click', () => this.adminAuthed ? this.signOutAdmin() : this.openAdminDialog());
      byId('admin-guard-button').addEventListener('click', () => this.openAdminDialog());
      byId('admin-refresh').addEventListener('click', () => this.loadAdminUploads());
    },

    renderQueue() {
      const items = this.queue ? this.queue.items : [];
      byId('queue-count').textContent = items.length;
      byId('nav-transfer-count').textContent = window.StorageService ? Object.keys(StorageService.getAllUploads()).length : 0;
      byId('queue-empty').classList.toggle('hidden', items.length > 0);
      byId('queue-total').textContent = items.length + (items.length === 1 ? ' file' : ' files') + ' · ' + sizeText(items.reduce((sum, item) => sum + (item.file.size || 0), 0));
      const active = items.filter((item) => ['hashing', 'uploading', 'retrying', 'verifying'].includes(item.uploader.state)).length;
      byId('queue-summary').textContent = active ? active + ' active' : (items.length ? 'Ready to transfer' : 'No active transfers');
      if (this.selectedItem && !items.includes(this.selectedItem)) this.selectedItem = items[0] || null;
      this.renderSelectedFile();
      byId('start-all').disabled = this.serviceStatus !== 'ok' || !items.some((item) => ['queued', 'ready'].includes(item.status));
      byId('pause-all').disabled = !active;
      byId('resume-all').disabled = !items.some((item) => item.status === 'paused');
      byId('cancel-all').disabled = !items.some((item) => !['complete', 'cancelled'].includes(item.status));
      const list = byId('queue-list');
      list.replaceChildren();
      for (const item of items) {
        const state = item.status || item.uploader.state || 'queued';
        const progress = this.progress.get(item.id) || {};
        const percent = Math.max(0, Math.min(100, Number(progress.percent) || (state === 'complete' ? 100 : 0)));
        const row = document.createElement('article');
        row.className = 'queue-item' + (this.selectedItem && this.selectedItem.id === item.id ? ' is-selected' : '');
        row.tabIndex = 0;
        row.setAttribute('aria-label', item.file.name + ', ' + state + ', ' + percent + ' percent');
        row.addEventListener('click', () => this.selectItem(item));
        row.addEventListener('keydown', (event) => { if (event.key === 'Enter') this.selectItem(item); });
        const glyph = document.createElement('div'); glyph.className = 'file-glyph'; glyph.appendChild(icon(fileIcon(item.file.name)));
        const main = document.createElement('div'); main.className = 'item-main';
        const title = document.createElement('div'); title.className = 'item-title';
        const name = document.createElement('strong'); name.textContent = item.file.webkitRelativePath || item.file.name; name.title = name.textContent;
        const status = document.createElement('span'); status.className = 'item-status'; status.dataset.status = state; status.textContent = state;
        title.append(name, status);
        const count = item.uploader.totalChunks || (this.storageMode === 'local' && !this.getUploadOptions().adaptive ? Math.ceil(item.file.size / this.getUploadOptions().chunkSizeBytes) : '—');
        const sub = document.createElement('div'); sub.className = 'item-sub'; sub.textContent = sizeText(item.file.size) + ' · ' + percent + '% · ' + count + ' chunks' + (progress.etaSec && progress.etaSec !== '--' ? ' · ETA ' + progress.etaSec : '');
        const track = document.createElement('div'); track.className = 'item-progress' + (state === 'complete' ? ' complete' : '');
        const fill = document.createElement('span'); fill.style.width = percent + '%'; track.appendChild(fill);
        main.append(title, sub, track);
        if (state === 'failed' && item.error) {
          const failure = document.createElement('p');
          failure.className = 'item-error';
          failure.textContent = item.error;
          main.appendChild(failure);
        }
        const controls = document.createElement('div'); controls.className = 'item-controls';
        if (['uploading', 'retrying', 'hashing'].includes(state)) controls.appendChild(this.itemButton('pause', 'Pause', () => this.queue.pause(item.id)));
        if (state === 'paused') controls.appendChild(this.itemButton('play', 'Resume', () => this.queue.resume(item.id)));
        if (state === 'failed') controls.appendChild(this.itemButton('rotate', 'Retry', () => this.queue.retry(item.id)));
        if (!['complete', 'cancelled'].includes(state)) controls.appendChild(this.itemButton('x', 'Cancel', () => this.confirm('Cancel ' + item.file.name + '?', () => this.queue.cancel(item.id))));
        if (state === 'complete') controls.appendChild(this.itemButton('check', 'Share', () => this.showShare(item, item.uploader.completionData || {})));
        if (['queued', 'ready', 'paused', 'failed'].includes(state)) controls.appendChild(this.itemButton('upload', 'Prioritize', () => this.queue.prioritize(item.id)));
        row.append(glyph, main, controls); list.appendChild(row);
      }
    },

    itemButton(label, title, handler) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'item-control'; button.appendChild(icon(label));
      button.title = title; button.setAttribute('aria-label', title);
      button.addEventListener('click', (event) => { event.stopPropagation(); handler(); });
      return button;
    },
    selectItem(item) {
      this.selectedItem = item;
      this.renderQueue();
      this.updateMetrics(this.progress.get(item.id) || {});
      this.drawChunkMap();
      if (item.uploader.state === 'complete') this.showShare(item, item.uploader.completionData || {});
    },
    renderSelectedFile() {
      const item = this.selectedItem, card = byId('selected-file-card');
      card.replaceChildren(); card.classList.toggle('hidden', !item);
      if (!item) {
        byId('monitor-status').textContent = 'Ready when you are';
        byId('monitor-percent').textContent = '0%';
        byId('monitor-fill').style.width = '0%';
        byId('monitor-bytes').textContent = '0 B of 0 B uploaded';
        byId('monitor-eta').textContent = 'ETA —';
        return;
      }
      const glyph = document.createElement('span'); glyph.className = 'file-glyph'; glyph.appendChild(icon(fileIcon(item.file.name)));
      const detail = document.createElement('span');
      const name = document.createElement('strong'); name.textContent = item.file.name;
      const sub = document.createElement('small');
      const count = item.uploader.totalChunks || (this.storageMode === 'local' && !this.getUploadOptions().adaptive ? Math.ceil(item.file.size / this.getUploadOptions().chunkSizeBytes) : '—');
      sub.textContent = sizeText(item.file.size) + ' · ' + count + ' chunks · ' + (item.uploader.fileSha256 ? 'SHA-256 calculated' : item.status === 'hashing' ? 'Calculating SHA-256…' : 'SHA-256 pending');
      detail.append(name, sub); card.append(glyph, detail);
      this.updateMonitor(this.progress.get(item.id) || {});
    },
    updateMonitor(progress) {
      const item = this.selectedItem;
      if (!item) return;
      const state = item.status || item.uploader.state || 'queued';
      const percent = state === 'complete' ? 100 : Math.max(0, Math.min(100, Number(progress.percent) || 0));
      const done = state === 'complete' ? item.file.size : Number(progress.bytesDone) || item.uploader.bytesDone || 0;
      byId('monitor-status').textContent = state === 'complete' ? 'Verified on server' : state.charAt(0).toUpperCase() + state.slice(1);
      byId('monitor-percent').textContent = percent + '%';
      byId('monitor-fill').style.width = percent + '%';
      byId('monitor-fill').parentElement.setAttribute('aria-valuenow', String(percent));
      byId('monitor-bytes').textContent = sizeText(done) + ' of ' + sizeText(item.file.size) + ' uploaded';
      byId('monitor-eta').textContent = state === 'complete' ? 'Complete' : 'ETA ' + (progress.etaSec || '—');
    },
    updateMetrics(progress) {
      this.updateMonitor(progress);
      byId('metric-speed').textContent = Number(progress.speedMBps || 0).toFixed(2);
      byId('metric-chunks').textContent = Number(progress.doneChunks || 0).toLocaleString();
      byId('metric-chunks-total').textContent = '/ ' + Number(progress.totalChunks || (this.selectedItem && this.selectedItem.uploader.totalChunks) || 0).toLocaleString();
      byId('metric-retries').textContent = this.retryCount;
      if (progress.speedMBps != null) {
        this.throughput.push(Math.max(0, Number(progress.speedMBps) || 0));
        if (this.throughput.length > 60) this.throughput.shift();
        this.drawChart();
      }
    },
    drawChart() {
      const values = this.throughput.length ? this.throughput : [0];
      const max = Math.max(1, ...values) * 1.2;
      const points = values.map((value, index) => {
        const x = values.length === 1 ? 0 : index * 600 / (values.length - 1);
        return [x, 180 - value / max * 158];
      });
      const line = points.map((point, index) => (index ? 'L' : 'M') + point[0].toFixed(1) + ' ' + point[1].toFixed(1)).join(' ');
      const end = points[points.length - 1];
      byId('chart-line').setAttribute('d', line);
      byId('chart-area').setAttribute('d', line + ' L' + end[0].toFixed(1) + ' 180 L0 180 Z');
    },
    addProtocolEvent(event) {
      if (!event) return;
      this.eventLog.unshift({
        at: event.at || Date.now(),
        method: event.method || '',
        url: event.url || event.message || '',
        status: event.status || event.code || '',
        latencyMs: event.latencyMs
      });
      if (this.eventLog.length > 120) this.eventLog.length = 120;
      this.renderProtocol();
    },
    renderProtocol() {
      byId('event-count').textContent = this.eventLog.length + ' events';
      const list = byId('event-list'); list.replaceChildren();
      for (const item of this.eventLog) {
        const row = document.createElement('li'); row.className = 'event-row';
        const time = document.createElement('span'); time.className = 'event-time'; time.textContent = new Date(item.at).toLocaleTimeString();
        const code = document.createElement('span'); code.className = 'event-code';
        const status = Number(item.status);
        if (status >= 400 || /error|fail|kill|mismatch/i.test(text(item.status))) code.classList.add('is-error');
        else if (status >= 300 || /retry|backoff/i.test(text(item.status))) code.classList.add('is-warning');
        code.textContent = text(item.status || item.method || '•');
        const message = document.createElement('span'); message.className = 'event-message'; message.textContent = (item.method ? item.method + ' ' : '') + item.url;
        const latency = document.createElement('span'); latency.className = 'event-latency'; latency.textContent = item.latencyMs == null ? '' : Math.round(item.latencyMs) + ' ms';
        row.append(time, code, message, latency); list.appendChild(row);
      }
    },
    handleChunkMetric(event) {
      if (!event || !event.item) return;
      let map = this.chunkMetrics.get(event.item.id);
      if (!map) { map = new Map(); this.chunkMetrics.set(event.item.id, map); }
      map.set(event.index, event);
      if (event.durationMs != null) {
        this.latencyValues.push(Number(event.durationMs));
        if (this.latencyValues.length > 30) this.latencyValues.shift();
        byId('metric-latency').textContent = Math.round(this.latencyValues.reduce((a, b) => a + b, 0) / this.latencyValues.length);
      }
      if (event.retries) byId('metric-retries').textContent = this.retryCount = Math.max(this.retryCount, event.retries);
      if (this.selectedItem && this.selectedItem.id === event.item.id) this.drawChunkMap();
    },
    bindChunkMap() {
      const canvas = byId('chunk-map'), tooltip = byId('chunk-tooltip');
      canvas.addEventListener('mousemove', (event) => {
        const index = this.chunkIndexAt(event);
        if (index < 0) { tooltip.classList.add('hidden'); return; }
        const item = this.selectedItem, metric = (this.chunkMetrics.get(item.id) || new Map()).get(index);
        const state = (item.uploader.chunkStates || [])[index] || 'waiting';
        const chunkSize = item.uploader.plainChunkSize || item.uploader.chunkSize || 2 * 1024 * 1024;
        const chunkBytes = Math.max(0, Math.min(chunkSize, item.file.size - index * chunkSize));
        tooltip.textContent = '#' + (index + 1) + ' · ' + sizeText(chunkBytes) + ' · ' + state + (metric && metric.durationMs != null ? ' · ' + Math.round(metric.durationMs) + ' ms' : '');
        tooltip.style.left = Math.min(event.offsetX + 10, canvas.clientWidth - 120) + 'px';
        tooltip.style.top = Math.min(event.offsetY + 10 - canvas.parentElement.scrollTop, 120) + 'px';
        tooltip.classList.remove('hidden');
      });
      canvas.addEventListener('mouseleave', () => tooltip.classList.add('hidden'));
      canvas.addEventListener('click', (event) => {
        const index = this.chunkIndexAt(event);
        if (index >= 0) this.inspectChunk(index);
      });
    },
    chunkIndexAt(event) {
      const item = this.selectedItem, states = item && item.uploader.chunkStates;
      if (!states || !states.length || !this.mapGeometry) return -1;
      const x = event.offsetX, y = event.offsetY;
      const col = Math.floor((x - this.mapGeometry.pad) / this.mapGeometry.pitch);
      const row = Math.floor((y - this.mapGeometry.pad) / this.mapGeometry.pitch);
      const index = row * this.mapGeometry.cols + col;
      if (col < 0 || row < 0 || col >= this.mapGeometry.cols || index < 0 || index >= states.length) return -1;
      return index;
    },
    drawChunkMap() {
      const canvas = byId('chunk-map');
      if (!canvas) return;
      const states = this.selectedItem && this.selectedItem.uploader.chunkStates || [];
      const width = Math.max(100, canvas.parentElement.clientWidth - 2);
      const pitch = states.length > 50000 ? 5 : 8, cell = pitch - 2, pad = 8;
      const cols = Math.max(1, Math.floor((width - pad * 2) / pitch));
      const rows = Math.ceil(states.length / cols);
      const height = Math.max(150, pad * 2 + rows * pitch);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.style.height = height + 'px'; canvas.style.width = width + 'px';
      canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
      const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
      const css = getComputedStyle(document.documentElement);
      const colors = { waiting: css.getPropertyValue('--line-strong').trim(), sending: css.getPropertyValue('--accent').trim(), done: css.getPropertyValue('--green').trim(), failed: css.getPropertyValue('--red').trim(), retrying: css.getPropertyValue('--amber').trim() };
      ctx.fillStyle = css.getPropertyValue('--surface-2').trim(); ctx.fillRect(0, 0, width, height);
      if (!states.length) {
        ctx.fillStyle = css.getPropertyValue('--subtle').trim(); ctx.font = '11px Inter, sans-serif';
        ctx.fillText('Choose a transfer to inspect its chunks.', 14, 78);
      } else {
        for (let index = 0; index < states.length; index++) {
          const col = index % cols, row = Math.floor(index / cols);
          ctx.fillStyle = colors[states[index]] || colors.waiting;
          ctx.fillRect(pad + col * pitch, pad + row * pitch, cell, cell);
        }
      }
      this.mapGeometry = { cols, pitch, cell, pad };
      byId('map-count').textContent = states.length.toLocaleString() + ' chunks';
      byId('chunk-detail').textContent = this.selectedItem ? this.selectedItem.file.name + ' · Click a cell to inspect its byte range.' : 'Select a transfer to inspect individual chunks.';
    },
    inspectChunk(index) {
      const item = this.selectedItem;
      if (!item) return;
      const uploader = item.uploader, metric = (this.chunkMetrics.get(item.id) || new Map()).get(index);
      const size = uploader.plainChunkSize || uploader.chunkSize || uploader.chunkSizeBytes || (uploader.options && uploader.options.chunkSizeBytes) || 2 * 1024 * 1024;
      const start = metric && metric.startByte != null ? metric.startByte : index * size;
      const end = metric && metric.endByte != null ? metric.endByte : Math.min(item.file.size, start + size);
      const state = (uploader.chunkStates || [])[index] || 'waiting';
      const detail = byId('chunk-detail');
      detail.replaceChildren();
      const content = document.createElement('span');
      content.textContent = 'Chunk #' + (index + 1) + ' · ' + sizeText(start) + '–' + sizeText(end) + ' · ' + state + (metric ? ' · ' + (metric.sha256 || 'SHA pending').slice(0, 12) + ' · ' + (metric.durationMs || '—') + ' ms · ' + (metric.retries || 0) + ' retries' : '');
      detail.appendChild(content);
      if (typeof this.queue.retryChunk === 'function' && ['paused', 'failed'].includes(item.status) && state !== 'done') {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'text-button'; button.textContent = 'Retry chunk';
        button.addEventListener('click', () => this.queue.retryChunk(item.id, index).catch((error) => this.toast(error.message, 'error')));
        detail.appendChild(button);
      }
    },

    showShare(item, data) {
      if (!item) return;
      const stored = window.StorageService && StorageService.getUpload(StorageService.getFileFingerprint(item.file)) || {};
      const url = data.downloadUrl || item.downloadUrl || item.uploader.downloadUrl || stored.downloadUrl;
      if (!url) return;
      this.shareItem = item;
      this.shareData = data;
      const full = absoluteUrl(url);
      byId('share-card').classList.remove('hidden');
      const encrypted = !!(item.uploader.encryption && item.uploader.encryption.enabled);
      byId('share-title').textContent = 'Upload successfully verified';
      const duration = item.uploader.startTime ? Math.max(1, Math.round((Date.now() - item.uploader.startTime) / 1000)) : null;
      byId('share-meta').textContent = item.file.name + ' · ' + sizeText(item.file.size) + (duration ? ' · ' + duration + 's' : '') + ' · SHA-256 verified';
      byId('share-card').querySelector('p').textContent = encrypted
        ? 'The decryption key is in this complete link. Keep it safe: the server cannot recover it.'
        : 'Integrity verified. Anyone with this capability link can access the file until it expires.';
      byId('share-link').value = full;
      byId('download-file').href = full;
      if (encrypted) {
        byId('download-file').removeAttribute('download');
        byId('download-file').textContent = 'Open secure download';
      } else {
        byId('download-file').setAttribute('download', '');
        byId('download-file').textContent = 'Download Merged File';
      }
      this.renderPreview(item, full);
      this.renderQr(full);
      if (this.activeScreen !== 'upload') this.showScreen('upload');
      byId('share-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    },
    async copyShareLink() {
      const url = byId('share-link').value;
      if (!url) return;
      try { await navigator.clipboard.writeText(url); this.toast('Share link copied', 'success'); }
      catch (_) { byId('share-link').select(); document.execCommand('copy'); this.toast('Share link copied', 'success'); }
    },
    async refreshShareLink() {
      const item = this.shareItem;
      if (!item || !item.uploader.uploadId) return;
      const token = item.uploader.uploadToken || (window.StorageService && StorageService.getUpload(StorageService.getFileFingerprint(item.file)) || {}).uploadToken;
      if (!token) { this.toast('Upload capability unavailable. Reattach the file.', 'error'); return; }
      const seconds = Number(byId('share-expiry').value);
      try {
        const res = await fetch(apiBase() + '/api/uploads/' + encodeURIComponent(item.uploader.uploadId) + '/share', {
          method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Upload-Token': token },
          body: JSON.stringify({ expiresInSeconds: seconds || null })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not update link');
        const previous = validSameOriginUrl(byId('share-link').value);
        const next = validSameOriginUrl(data.downloadUrl);
        if (!next) throw new Error('Server returned an invalid share link');
        if (previous && previous.pathname.startsWith('/share/')) {
          next.pathname = previous.pathname;
          next.hash = previous.hash;
        }
        const url = next.href;
        byId('share-link').value = url;
        byId('download-file').href = url;
        item.downloadUrl = url;
        item.uploader.downloadUrl = url;
        if (window.StorageService) {
          StorageService.saveUpload(StorageService.getFileFingerprint(item.file), {
            downloadUrl: url, shareToken: data.shareToken
          });
          this.renderHistory();
        }
        this.shareData = Object.assign({}, this.shareData, data, { downloadUrl: url });
        this.renderPreview(item, url);
        this.renderQr(url);
        this.toast('Share link updated', 'success');
      } catch (error) { this.toast(error.message, 'error'); }
    },
    async renderPreview(item, url) {
      this.previewController?.abort();
      if (this.previewObjectUrl) URL.revokeObjectURL(this.previewObjectUrl);
      this.previewObjectUrl = null;
      const controller = new AbortController();
      this.previewController = controller;
      const host = byId('share-preview'); host.replaceChildren();
      const parsed = validSameOriginUrl(url);
      if (!parsed || parsed.hash || !item?.file) return;
      // Preview the sender's local file. Fetching a capability link here would
      // consume one of its permitted downloads before a recipient opens it.
      const localUrl = () => {
        this.previewObjectUrl = URL.createObjectURL(item.file);
        return this.previewObjectUrl;
      };
      const mime = item.file.type || '';
      if (['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'].includes(mime)) {
        const image = document.createElement('img'); image.alt = 'Preview of ' + item.file.name; image.loading = 'lazy'; image.src = localUrl(); host.appendChild(image);
      } else if (mime.startsWith('video/')) {
        const video = document.createElement('video'); video.controls = true; video.preload = 'metadata'; video.src = localUrl(); host.appendChild(video);
      } else if (mime.startsWith('audio/')) {
        const audio = document.createElement('audio'); audio.controls = true; audio.preload = 'metadata'; audio.src = localUrl(); host.appendChild(audio);
      } else if (mime === 'application/pdf') {
        const frame = document.createElement('iframe'); frame.title = 'PDF preview'; frame.setAttribute('sandbox', ''); frame.src = localUrl(); host.appendChild(frame);
      } else if (mime.startsWith('text/') || /\.(txt|md|csv|json|log|py|js|css)$/i.test(item.file.name)) {
        try {
          const limit = 20000;
          const content = await item.file.slice(0, limit).text();
          if (controller.signal.aborted) return;
          const pre = document.createElement('pre');
          pre.textContent = content + (item.file.size > limit ? '\n… preview limited to 20 KB' : '');
          host.appendChild(pre);
        } catch (_) {}
      }
    },
    renderQr(url) {
      const box = byId('share-qr'), wrap = box.parentElement;
      box.replaceChildren();
      if (!window.QRCode || !url) { wrap.classList.add('hidden'); return; }
      wrap.classList.remove('hidden');
      try { new QRCode(box, { text: url, width: 112, height: 112, correctLevel: QRCode.CorrectLevel.M }); }
      catch (_) { wrap.classList.add('hidden'); }
    },

    renderHistory() {
      const records = window.StorageService ? Object.values(StorageService.getAllUploads()) : [];
      const query = byId('history-search').value.trim().toLowerCase();
      const filter = byId('history-status').value;
      const sort = byId('history-sort').value;
      const visible = records.filter((record) => {
        const matchesName = (record.fileName || '').toLowerCase().includes(query);
        return matchesName && (filter === 'all' || record.status === filter);
      });
      visible.sort((a, b) => {
        if (sort === 'size-desc') return (Number(b.size) || 0) - (Number(a.size) || 0);
        if (sort === 'size-asc') return (Number(a.size) || 0) - (Number(b.size) || 0);
        const dates = new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
        return sort === 'oldest' ? -dates : dates;
      });
      byId('history-count').textContent = visible.length + (visible.length === records.length ? '' : ' / ' + records.length);
      byId('nav-transfer-count').textContent = records.length;
      const body = byId('my-uploads-body'); body.replaceChildren();
      if (!records.length) { this.emptyTable(body, 5, 'No transfers in this browser yet.'); return; }
      if (!visible.length) { this.emptyTable(body, 5, 'No transfers match these filters.'); return; }
      for (const record of visible) {
        const row = document.createElement('tr');
        const name = document.createElement('td'); name.className = 'file-cell';
        const glyph = document.createElement('span'); glyph.className = 'file-type-icon'; glyph.appendChild(icon(fileIcon(record.fileName)));
        const fileDetails = document.createElement('span'); fileDetails.className = 'file-details';
        const strong = document.createElement('strong'); strong.textContent = record.fileName || 'Untitled';
        const sub = document.createElement('small');
        const done = Array.isArray(record.doneChunks) ? record.doneChunks.length : 0;
        sub.textContent = (record.status === 'complete' ? 'Verified' : done + ' / ' + (record.totalChunks || 0) + ' chunks') + (record.uploadId ? ' · ' + record.uploadId : '');
        fileDetails.append(strong, sub);
        if (record.status !== 'complete' && record.totalChunks) {
          const track = document.createElement('span'); track.className = 'history-progress';
          const fill = document.createElement('span'); fill.style.width = Math.min(100, done / record.totalChunks * 100) + '%';
          track.appendChild(fill); fileDetails.appendChild(track);
        }
        name.append(glyph, fileDetails);
        const size = document.createElement('td'); size.textContent = sizeText(record.size);
        const status = document.createElement('td'); const badge = document.createElement('span'); badge.className = 'status-tag ' + record.status; badge.textContent = record.status || 'unknown'; status.appendChild(badge);
        const date = document.createElement('td'); date.textContent = safeDate(record.updatedAt);
        const action = document.createElement('td');
        if (record.status === 'complete' && record.downloadUrl) {
          const link = document.createElement('a'); link.className = 'button button-secondary button-small'; link.textContent = 'Download'; link.href = absoluteUrl(record.downloadUrl); link.rel = 'noopener'; action.appendChild(link);
        } else if (['uploading', 'paused', 'failed'].includes(record.status)) {
          const button = document.createElement('button'); button.className = 'button button-secondary button-small'; button.textContent = 'Reattach';
          button.addEventListener('click', () => { this.pendingResume = record; this.showScreen('upload'); this.openResumeDialog(); }); action.appendChild(button);
        }
        row.append(name, size, status, date, action); body.appendChild(row);
      }
    },
    emptyTable(body, columns, message) {
      const row = document.createElement('tr'), cell = document.createElement('td');
      cell.colSpan = columns; cell.className = 'table-empty'; cell.textContent = message; row.appendChild(cell); body.appendChild(row);
    },
    updateResumeBanner(recordOverride) {
      if (!window.StorageService || !StorageService.findUnfinishedUpload) return;
      const record = recordOverride || StorageService.findUnfinishedUpload();
      if (!record) return;
      this.pendingResume = record;
      byId('resume-banner-text').textContent = record.fileName + ' · ' + sizeText(record.size) + ' · last modified ' + safeDate(record.lastModified);
      byId('resume-banner').classList.remove('hidden');
    },
    openResumeDialog() {
      if (!this.pendingResume) return;
      const record = this.pendingResume;
      byId('resume-message').textContent = 'Choose ' + record.fileName + ' (' + sizeText(record.size) + ') from your device. Its name, size, and modification time must match.';
      byId('resume-dialog').showModal();
    },
    async checkHealth() {
      const chip = byId('connection-status');
      try {
        const response = await fetch(apiBase() + '/api/health');
        const health = await response.json().catch(() => ({}));
        if (health.status === 'unconfigured') {
          this.serviceStatus = 'unconfigured';
          chip.classList.remove('is-online'); chip.classList.add('is-offline');
          chip.querySelector('span:last-child').textContent = 'Storage unconfigured';
          byId('transfer-hint').textContent = 'This deployment needs object storage configuration before uploads can start.';
          this.renderQueue();
          return;
        }
        if (!response.ok) throw new Error('unavailable');
        this.serviceStatus = 'ok';
        this.storageMode = health.storageMode || 'local';
        const chosen = Number(byId('chunk-size-select').value);
        byId('transfer-hint').textContent = chosen > 4 * 1024 * 1024 ? 'Larger parts require direct object storage. Proxy mode is capped at 4 MB.' : 'Proxy uploads use server-safe chunks. Direct object storage supports larger parts.';
        if (this.storageMode === 's3') {
          byId('apply-chaos').disabled = true;
          byId('run-benchmark').disabled = true;
          byId('chaos-feedback').textContent = 'Chaos injection is available only for proxy uploads. Direct object storage bypasses Flask.';
          byId('benchmark-results').textContent = 'Proxy benchmark unavailable with direct object storage.';
          document.querySelector('#screen-test-lab .lab-badge').textContent = 'PROXY-ONLY LAB';
        }
        chip.classList.remove('is-offline'); chip.classList.add('is-online'); chip.querySelector('span:last-child').textContent = 'Service online';
        this.renderQueue();
      } catch (_) {
        this.serviceStatus = 'offline';
        chip.classList.remove('is-online'); chip.classList.add('is-offline'); chip.querySelector('span:last-child').textContent = 'Service offline';
        byId('transfer-hint').textContent = 'Upload service is unavailable. Check your connection and try again.';
        this.renderQueue();
      }
    },
    openAdminDialog() {
      byId('admin-error').classList.add('hidden');
      byId('admin-token').value = '';
      byId('admin-dialog').showModal();
      byId('admin-token').focus();
    },
    async verifyAdminToken(token, notify = true) {
      try {
        const response = await fetch(apiBase() + '/api/admin/auth', { headers: { Authorization: 'Bearer ' + token } });
        if (!response.ok) throw new Error('Invalid admin token');
        this.adminToken = token; this.adminAuthed = true;
        sessionStorage.setItem('relay-admin-token', token);
        byId('role-user').classList.remove('is-active'); byId('role-admin').classList.add('is-active');
        byId('admin-auth-button').textContent = 'Sign out';
        byId('admin-guard').classList.add('hidden'); byId('admin-content').classList.remove('hidden');
        if (byId('admin-dialog').open) byId('admin-dialog').close();
        if (notify) this.toast('Admin session verified', 'success');
        if (notify) this.showScreen('all-uploads');
        else if (this.activeScreen === 'all-uploads') this.loadAdminUploads();
        return true;
      } catch (error) {
        this.adminAuthed = false; this.adminToken = '';
        sessionStorage.removeItem('relay-admin-token');
        byId('role-user').classList.add('is-active'); byId('role-admin').classList.remove('is-active');
        byId('admin-auth-button').textContent = 'Sign in';
        byId('admin-guard').classList.remove('hidden'); byId('admin-content').classList.add('hidden');
        if (notify) {
          byId('admin-error').textContent = error.message;
          byId('admin-error').classList.remove('hidden');
        }
        return false;
      }
    },
    signOutAdmin() {
      this.adminToken = ''; this.adminAuthed = false;
      sessionStorage.removeItem('relay-admin-token');
      byId('role-user').classList.add('is-active'); byId('role-admin').classList.remove('is-active');
      byId('admin-auth-button').textContent = 'Sign in';
      byId('admin-content').classList.add('hidden');
      byId('admin-guard').classList.remove('hidden');
      this.toast('Signed out of admin');
    },
    async loadAdminUploads() {
      if (!this.adminAuthed) {
        byId('admin-guard').classList.remove('hidden');
        byId('admin-content').classList.add('hidden');
        return;
      }
      const body = byId('admin-uploads-body'); body.replaceChildren();
      body.setAttribute('aria-busy', 'true');
      for (let rowIndex = 0; rowIndex < 3; rowIndex++) {
        const row = document.createElement('tr'); row.className = 'skeleton-row';
        for (let column = 0; column < 9; column++) {
          const cell = document.createElement('td'), line = document.createElement('span');
          line.className = 'skeleton-line'; cell.appendChild(line); row.appendChild(cell);
        }
        body.appendChild(row);
      }
      try {
        const response = await fetch(apiBase() + '/api/admin/uploads', { headers: { Authorization: 'Bearer ' + this.adminToken } });
        if (response.status === 401 || response.status === 403) { this.signOutAdmin(); this.toast('Admin session expired', 'error'); return; }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Could not load uploads');
        this.adminUploads = Array.isArray(data.uploads) ? data.uploads : [];
        byId('admin-total').textContent = this.adminUploads.length.toLocaleString();
        const complete = this.adminUploads.filter((upload) => upload.status === 'complete').length;
        byId('admin-complete').textContent = complete.toLocaleString();
        byId('admin-incomplete').textContent = (this.adminUploads.length - complete).toLocaleString();
        byId('admin-storage').textContent = sizeText(data.storage && data.storage.totalBytes);
        if (data.storage) byId('admin-storage-summary').textContent = (data.storage.fileCount || 0) + ' storage objects';
        this.renderAdminUploads();
      } catch (error) {
        body.replaceChildren(); this.emptyTable(body, 9, error.message);
      } finally {
        body.removeAttribute('aria-busy');
      }
    },
    renderAdminUploads() {
      const body = byId('admin-uploads-body'); body.replaceChildren();
      const query = byId('admin-search').value.trim().toLowerCase();
      const visible = this.adminUploads.filter((upload) => (upload.fileName || '').toLowerCase().includes(query) || (upload.uploadId || '').toLowerCase().includes(query));
      if (!this.adminUploads.length) { this.emptyTable(body, 9, 'No uploads on this server.'); return; }
      if (!visible.length) { this.emptyTable(body, 9, 'No sessions match that search.'); return; }
      for (const upload of visible) {
          const row = document.createElement('tr');
          const id = document.createElement('td'), code = document.createElement('code'); code.textContent = upload.uploadId; id.appendChild(code);
          const name = document.createElement('td'); name.className = 'file-cell';
          const glyph = document.createElement('span'); glyph.className = 'file-type-icon'; glyph.appendChild(icon(fileIcon(upload.fileName)));
          const strong = document.createElement('strong'); strong.textContent = upload.fileName; name.append(glyph, strong);
          const size = document.createElement('td'); size.textContent = sizeText(upload.size);
          const progress = document.createElement('td'); progress.textContent = (upload.received || []).length + ' / ' + upload.totalChunks;
          const status = document.createElement('td'), badge = document.createElement('span'); badge.className = 'status-tag ' + upload.status; badge.textContent = upload.status; status.appendChild(badge);
          const sha = document.createElement('td'), checksum = document.createElement('code'); checksum.className = 'checksum'; checksum.textContent = (upload.mergedSha256 || upload.fileSha256 || '—').slice(0, 12); checksum.title = upload.mergedSha256 || upload.fileSha256 || ''; sha.appendChild(checksum);
          const created = document.createElement('td'); created.textContent = safeDate(upload.createdAt);
          const updated = document.createElement('td'); updated.textContent = safeDate(upload.updatedAt);
          const action = document.createElement('td'), button = document.createElement('button');
          button.type = 'button'; button.className = 'button button-secondary button-small'; button.textContent = 'Delete';
          button.addEventListener('click', () => this.confirm('Delete ' + upload.fileName + ' and all stored chunks?', () => this.deleteAdminUpload(upload.uploadId)));
          action.appendChild(button); row.append(id, name, size, progress, status, sha, created, updated, action); body.appendChild(row);
      }
    },
    async deleteAdminUpload(id) {
      try {
        const response = await fetch(apiBase() + '/api/admin/uploads/' + encodeURIComponent(id), { method: 'DELETE', headers: { Authorization: 'Bearer ' + this.adminToken } });
        if (!response.ok) throw new Error('Could not delete upload');
        this.toast('Upload deleted', 'success');
        this.loadAdminUploads();
      } catch (error) { this.toast(error.message, 'error'); }
    },

    bindChaosLab() {
      ['fail', 'kill', 'corrupt'].forEach((field) => {
        byId('chaos-' + field).addEventListener('input', () => {
          byId('chaos-' + field + '-value').textContent = byId('chaos-' + field).value + '%';
        });
      });
      document.querySelectorAll('[data-chaos-preset]').forEach((button) => button.addEventListener('click', () => this.setChaosPreset(button.dataset.chaosPreset)));
      byId('apply-chaos').addEventListener('click', () => this.applyChaos());
      byId('run-benchmark').addEventListener('click', () => this.runBenchmark());
      byId('export-benchmark-json').addEventListener('click', () => this.exportBenchmark('json'));
      byId('export-benchmark-csv').addEventListener('click', () => this.exportBenchmark('csv'));
      document.querySelectorAll('[data-payload-size]').forEach((button) => button.addEventListener('click', () => {
        byId('benchmark-size').value = button.dataset.payloadSize;
        document.querySelectorAll('[data-payload-size]').forEach((option) => {
          const active = option === button;
          option.classList.toggle('is-active', active);
          option.setAttribute('aria-pressed', String(active));
        });
      }));
    },
    refreshChaosSessions() {
      const select = byId('chaos-session'), selected = select.value;
      select.replaceChildren();
      const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Choose a queued session'; select.appendChild(placeholder);
      if (!this.queue) return;
      for (const item of this.queue.items) {
        if (['complete', 'cancelled'].includes(item.uploader.state)) continue;
        const option = document.createElement('option'); option.value = item.id; option.textContent = item.file.name + (item.uploader.uploadId ? ' · ' + item.uploader.uploadId : ' · queued'); select.appendChild(option);
      }
      if (Array.from(select.options).some((option) => option.value === selected)) select.value = selected;
    },
    chaosProfile() {
      return {
        failRate: Number(byId('chaos-fail').value),
        killAtPercent: Number(byId('chaos-kill').value),
        latencyMs: Number(byId('chaos-latency').value),
        jitterMs: Number(byId('chaos-jitter').value),
        corruptRate: Number(byId('chaos-corrupt').value)
      };
    },
    setChaosPreset(name) {
      const values = {
        clean: [0, 0, 0, 0, 0],
        unstable: [15, 0, 300, 100, 5],
        hostile: [35, 50, 800, 300, 20]
      }[name];
      if (!values) return;
      ['fail', 'kill', 'latency', 'jitter', 'corrupt'].forEach((field, index) => { byId('chaos-' + field).value = values[index]; });
      ['fail', 'kill', 'corrupt'].forEach((field) => byId('chaos-' + field + '-value').textContent = byId('chaos-' + field).value + '%');
      this.toast(name.charAt(0).toUpperCase() + name.slice(1) + ' profile selected');
    },
    async applyChaos() {
      if (this.storageMode === 's3') { this.toast('Chaos lab requires proxy storage', 'error'); return; }
      const id = byId('chaos-session').value, item = this.queue.items.find((candidate) => candidate.id === id);
      if (!item) { this.toast('Choose a transfer session first', 'error'); return; }
      const feedback = byId('chaos-feedback');
      feedback.textContent = 'Preparing session…';
      try {
        if (!item.uploader.uploadId && this.queue.prepare) await this.queue.prepare(id);
        const token = item.uploader.uploadToken;
        if (!item.uploader.uploadId || !token) throw new Error('Session is not ready. Start this transfer first.');
        const response = await fetch(apiBase() + '/api/uploads/' + encodeURIComponent(item.uploader.uploadId) + '/chaos', {
          method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Upload-Token': token },
          body: JSON.stringify(this.chaosProfile())
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Could not apply fault profile');
        feedback.textContent = 'Profile active for ' + item.uploader.uploadId + '. Other sessions are unaffected.';
        this.toast('Chaos profile applied', 'success');
        this.refreshChaosSessions();
      } catch (error) { feedback.textContent = error.message; this.toast(error.message, 'error'); }
    },
    createSyntheticFile(sizeMB, label) {
      const block = new Uint8Array(64 * 1024);
      for (let i = 0; i < block.length; i++) block[i] = (i * 31 + 17) & 255;
      const count = sizeMB * 16, chunks = [];
      for (let i = 0; i < count; i++) chunks.push(block);
      return new File(chunks, 'benchmark-' + label + '-' + Date.now() + '.bin', { type: 'application/octet-stream' });
    },
    async runBenchmark() {
      if (this.storageMode === 's3') { this.toast('Proxy benchmark is unavailable with direct object storage', 'error'); return; }
      if (this.benchRunning) return;
      this.benchRunning = true; this.benchResults = [];
      const button = byId('run-benchmark'), sizeMB = Number(byId('benchmark-size').value) || 5, profile = this.chaosProfile();
      byId('export-benchmark-json').disabled = true;
      byId('export-benchmark-csv').disabled = true;
      button.disabled = true; button.textContent = 'Running baseline…';
      byId('benchmark-results').textContent = 'Running baseline transfer…';
      try {
        this.benchResults.push(await this.runBenchmarkCase('baseline', sizeMB, { chunkSizeBytes: 2 * 1024 * 1024, concurrency: 1, adaptive: false, chaosProfile: profile }));
        button.textContent = 'Running parallel…';
        byId('benchmark-results').textContent = 'Running parallel transfer…';
        this.benchResults.push(await this.runBenchmarkCase('parallel', sizeMB, { chunkSizeBytes: 2 * 1024 * 1024, concurrency: 4, adaptive: true, chaosProfile: profile }));
        this.renderBenchmark();
        this.labHistory.unshift({ at: new Date().toISOString(), sizeMB, results: this.benchResults });
        this.labHistory = this.labHistory.slice(0, 10);
        try { localStorage.setItem('chunkupload-lab-history', JSON.stringify(this.labHistory)); } catch (_) {}
        this.renderLabHistory();
        byId('export-benchmark-json').disabled = false;
        byId('export-benchmark-csv').disabled = false;
      } catch (error) { byId('benchmark-results').textContent = error.message; this.toast(error.message, 'error'); }
      finally { button.disabled = false; button.textContent = 'Run benchmark →'; this.benchRunning = false; }
    },
    async runBenchmarkCase(label, sizeMB, options) {
      const file = this.createSyntheticFile(sizeMB, label), uploader = new ChunkUploader(options);
      const started = performance.now(), metrics = { retries: 0, chunks: 0, bytes: file.size, checksum: false };
      uploader.on('chunkMetric', (event) => { metrics.chunks++; metrics.retries += Number(event.retries) || 0; });
      uploader.on('telemetry', (event) => this.addProtocolEvent(event));
      uploader.on('complete', () => { metrics.checksum = true; });
      let errorMessage = '';
      try {
        await uploader.prepare(file);
        await uploader.start();
        if (uploader.state !== 'complete') throw new Error('Transfer did not finish verification.');
      } catch (error) { errorMessage = error.message || 'Transfer failed'; }
      const elapsed = Math.max(1, performance.now() - started);
      return {
        strategy: label,
        sizeMB, chunkSizeBytes: options.chunkSizeBytes, workers: options.concurrency,
        adaptive: options.adaptive, chaosProfile: options.chaosProfile, durationMs: Math.round(elapsed),
        throughputMBps: metrics.checksum ? Number((file.size / (1024 * 1024) / (elapsed / 1000)).toFixed(2)) : 0,
        chunks: metrics.chunks, retries: metrics.retries, checksumVerified: metrics.checksum, error: errorMessage,
        finishedAt: new Date().toISOString()
      };
    },
    renderBenchmark() {
      const box = byId('benchmark-results'); box.replaceChildren();
      const title = document.createElement('span'); title.textContent = 'Comparison complete'; box.appendChild(title);
      const labels = ['Strategy', 'Duration', 'Speed', 'Retries', 'Outcome'];
      const header = document.createElement('div'); header.className = 'benchmark-result-row';
      labels.forEach((label) => { const span = document.createElement('span'); span.textContent = label; header.appendChild(span); });
      box.appendChild(header);
      for (const result of this.benchResults) {
        const row = document.createElement('div'); row.className = 'benchmark-result-row';
        [result.strategy, (result.durationMs / 1000).toFixed(2) + ' s', result.throughputMBps + ' MB/s', result.retries, result.checksumVerified ? 'Verified' : 'Failed'].forEach((value) => {
          const span = document.createElement('span'); span.textContent = value; row.appendChild(span);
        }); box.appendChild(row);
      }
      const note = document.createElement('p'); note.textContent = this.benchResults.every((result) => result.checksumVerified)
        ? 'Both runs used the same payload and verified their SHA-256 on completion.'
        : 'One or more runs failed verification. Check the protocol trace and exported report.'; box.appendChild(note);
    },
    renderLabHistory() {
      const host = byId('lab-history'); host.replaceChildren();
      if (!Array.isArray(this.labHistory) || !this.labHistory.length) {
        const empty = document.createElement('p'); empty.className = 'table-empty'; empty.textContent = 'No benchmarks run yet. Results will be saved in this browser.'; host.appendChild(empty); return;
      }
      for (const run of this.labHistory) {
        if (!Array.isArray(run.results)) continue;
        const card = document.createElement('article'); card.className = 'lab-run';
        const heading = document.createElement('div'); heading.className = 'lab-run-heading';
        const title = document.createElement('strong'); title.textContent = sizeText(Number(run.sizeMB) * 1048576) + ' payload';
        const date = document.createElement('small'); date.textContent = safeDate(run.at);
        heading.append(title, date); card.appendChild(heading);
        const maxSpeed = Math.max(1, ...run.results.map((result) => Number(result.throughputMBps) || 0));
        for (const result of run.results) {
          const line = document.createElement('div'); line.className = 'lab-run-row';
          const label = document.createElement('span'); label.textContent = result.strategy === 'parallel' ? 'Parallel · 4 workers' : 'Baseline · 1 worker';
          const track = document.createElement('span'); track.className = 'lab-run-track';
          const fill = document.createElement('span'); fill.style.width = Math.max(2, (Number(result.throughputMBps) || 0) / maxSpeed * 100) + '%';
          track.appendChild(fill);
          const measured = document.createElement('strong'); measured.textContent = result.checksumVerified ? result.throughputMBps + ' MB/s' : 'Failed';
          line.append(label, track, measured); card.appendChild(line);
        }
        host.appendChild(card);
      }
    },
    exportBenchmark(format) {
      if (!this.benchResults.length) return;
      let content, mime, extension;
      if (format === 'json') {
        content = JSON.stringify({ generatedAt: new Date().toISOString(), results: this.benchResults }, null, 2);
        mime = 'application/json'; extension = 'json';
      } else {
        const keys = ['strategy', 'sizeMB', 'chunkSizeBytes', 'workers', 'adaptive', 'durationMs', 'throughputMBps', 'chunks', 'retries', 'checksumVerified', 'error', 'finishedAt'];
        content = keys.join(',') + '\n' + this.benchResults.map((result) => keys.map((key) => JSON.stringify(result[key])).join(',')).join('\n');
        mime = 'text/csv'; extension = 'csv';
      }
      const link = document.createElement('a'), url = URL.createObjectURL(new Blob([content], { type: mime }));
      link.href = url; link.download = 'chunkupload-benchmark-' + new Date().toISOString().slice(0, 10) + '.' + extension;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    },

    bindDialogs() {
      document.querySelectorAll('[data-close-dialog]').forEach((button) => button.addEventListener('click', () => button.closest('dialog').close()));
      document.querySelectorAll('dialog').forEach((dialog) => dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); }));
      byId('admin-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        await this.verifyAdminToken(byId('admin-token').value.trim());
      });
      byId('confirm-cancel').addEventListener('click', () => byId('confirm-dialog').close());
      byId('confirm-accept').addEventListener('click', () => {
        const action = this.confirmAction; this.confirmAction = null; byId('confirm-dialog').close();
        if (action) action();
      });
      byId('command-search').addEventListener('input', () => this.renderCommands());
      byId('command-search').addEventListener('keydown', (event) => {
        const items = Array.from(byId('command-results').querySelectorAll('.command-item'));
        if (event.key === 'ArrowDown') { event.preventDefault(); this.commandIndex = Math.min(items.length - 1, this.commandIndex + 1); this.highlightCommand(items); }
        if (event.key === 'ArrowUp') { event.preventDefault(); this.commandIndex = Math.max(0, this.commandIndex - 1); this.highlightCommand(items); }
        if (event.key === 'Enter' && items[this.commandIndex]) { event.preventDefault(); items[this.commandIndex].click(); }
      });
    },
    confirm(message, action) {
      this.confirmAction = action;
      byId('confirm-message').textContent = message;
      byId('confirm-dialog').showModal();
    },
    toast(message, variant) {
      const region = byId('toast-region'), node = document.createElement('div');
      node.className = 'toast ' + (variant || '');
      node.setAttribute('role', variant === 'error' ? 'alert' : 'status');
      const content = document.createElement('span'); content.textContent = message;
      const close = document.createElement('button'); close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', 'Dismiss notification'); close.addEventListener('click', () => node.remove());
      node.append(content, close); region.appendChild(node);
      setTimeout(() => node.remove(), 5000);
    },
    commands() {
      return [
        { label: 'Go to Upload Files', hint: 'Navigation', run: () => this.showScreen('upload') },
        { label: 'Go to My Uploads', hint: 'Navigation', run: () => this.showScreen('my-uploads') },
        { label: 'Go to Reliability Lab', hint: 'Navigation', run: () => this.showScreen('test-lab') },
        { label: 'Go to Server Sessions', hint: 'Navigation', run: () => this.showScreen('all-uploads') },
        { label: 'Go to About Project', hint: 'Navigation', run: () => this.showScreen('about') },
        { label: 'Toggle theme', hint: 'Appearance', run: () => this.toggleTheme() },
        { label: 'Pause all transfers', hint: 'Queue', run: () => this.queue.pauseAll() },
        { label: 'Resume all transfers', hint: 'Queue', run: () => this.queue.resumeAll() },
        { label: 'Cancel all transfers', hint: 'Queue', run: () => this.confirm('Cancel all unfinished transfers?', () => this.queue.cancelAll()) },
        { label: 'Select files', hint: 'Upload', run: () => { this.showScreen('upload'); byId('file-input').click(); } },
        { label: 'Clean chaos preset', hint: 'Lab', run: () => { this.showScreen('test-lab'); this.setChaosPreset('clean'); } },
        { label: 'Unstable chaos preset', hint: 'Lab', run: () => { this.showScreen('test-lab'); this.setChaosPreset('unstable'); } }
      ];
    },
    openCommands() {
      if (this.dialogOpen()) return;
      byId('command-dialog').showModal();
      byId('command-search').value = '';
      this.commandIndex = 0;
      this.renderCommands();
      byId('command-search').focus();
    },
    renderCommands() {
      const query = byId('command-search').value.trim().toLowerCase(), list = byId('command-results');
      list.replaceChildren();
      const commands = this.commands().filter((command) => command.label.toLowerCase().includes(query) || command.hint.toLowerCase().includes(query));
      this.commandIndex = 0;
      if (!commands.length) { const empty = document.createElement('div'); empty.className = 'command-empty'; empty.textContent = 'No commands found'; list.appendChild(empty); return; }
      commands.forEach((command, index) => {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'command-item' + (index === 0 ? ' is-selected' : '');
        const label = document.createElement('span'); label.textContent = command.label;
        const hint = document.createElement('span'); hint.textContent = command.hint;
        button.append(label, hint);
        button.addEventListener('click', () => { byId('command-dialog').close(); command.run(); });
        list.appendChild(button);
      });
    },
    highlightCommand(items) { items.forEach((item, index) => item.classList.toggle('is-selected', index === this.commandIndex)); }
  };
  window.App = App;
  window.addEventListener('DOMContentLoaded', () => App.init());
})();
