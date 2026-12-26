(() => {
  'use strict';

  const DB_NAME = 'vortex_launcher_db';
  const DB_VERSION = 1;
  const STORE_NAME = 'games';
  const SESSION_KEY = 'vortex_active_session';

  const ALLOWED_PROTOCOLS = new Set([
    'https:', 'http:', 'intent:', 'steam:', 'roblox:',
    'minecraft:', 'retroarch:', 'ppsspp:', 'duckstation:', 'aethersx2:'
  ]);
  const ALLOWED_PLATFORMS = ['Android', 'Web', 'Emulador', 'PC/Cloud'];
  const ALLOWED_STATUSES = ['Jogando', 'Backlog', 'Zerado', 'Pausado'];

  let db = null;
  let allGames = [];
  let activePlatform = 'Todos';
  let searchQuery = '';
  let featuredGameId = null;

  // --- Sanitização e Segurança ---
  function sanitizeText(value, maxLen = 100) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
  }

  function sanitizeUrl(raw, allowAppSchemes = true) {
    const cleaned = sanitizeText(raw, 500);
    if (!cleaned) return '';
    try {
      const parsed = new URL(cleaned);
      if (allowAppSchemes) {
        return ALLOWED_PROTOCOLS.has(parsed.protocol) ? cleaned : '';
      }
      return (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? cleaned : '';
    } catch {
      return '';
    }
  }

  function validateGameSchema(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const title = sanitizeText(obj.title, 80);
    const url = sanitizeUrl(obj.url, true);
    if (!title || !url) return null;

    const platform = ALLOWED_PLATFORMS.includes(obj.platform) ? obj.platform : 'Android';
    const status = ALLOWED_STATUSES.includes(obj.status) ? obj.status : 'Backlog';
    const cover = sanitizeUrl(obj.cover || '', false);
    const tags = sanitizeText(obj.tags || '', 120);
    const id = sanitizeText(obj.id || '', 64) || crypto.randomUUID();
    const playtimeMs = Number.isFinite(obj.playtimeMs) && obj.playtimeMs >= 0 ? Math.floor(obj.playtimeMs) : 0;
    const lastPlayed = Number.isFinite(obj.lastPlayed) && obj.lastPlayed >= 0 ? Math.floor(obj.lastPlayed) : 0;

    return { id, title, platform, status, url, cover, tags, playtimeMs, lastPlayed };
  }

  function formatPlaytime(ms) {
    const totalMin = Math.floor(ms / 60000);
    if (totalMin < 1) return '0 min';
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return hours > 0 ? `${hours}h ${mins}m` : `${mins} min`;
  }

  function showToast(msg) {
    const toast = document.getElementById('toast');
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.add('hidden'), 2800);
  }

  // --- Banco de Dados Local (IndexedDB) ---
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const database = e.target.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          database.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function getAllGames() {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  function putGame(game) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const req = tx.objectStore(STORE_NAME).put(game);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  function deleteGameFromDB(id) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const req = tx.objectStore(STORE_NAME).delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  // --- Contador de Tempo de Jogo via visibilitychange ---
  function startSessionTimer(gameId) {
    const payload = JSON.stringify({ gameId, startedAt: Date.now() });
    localStorage.setItem(SESSION_KEY, payload);
  }

  async function finalizeSessionTimerIfNeeded() {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return;
    localStorage.removeItem(SESSION_KEY);

    try {
      const session = JSON.parse(raw);
      const elapsed = Date.now() - Number(session.startedAt);
      // Ignora sessões menores que 10s ou maiores que 12h (evita erros de relógio)
      if (elapsed >= 10000 && elapsed <= 43200000) {
        const game = allGames.find(g => g.id === session.gameId);
        if (game) {
          game.playtimeMs = (game.playtimeMs || 0) + elapsed;
          game.lastPlayed = Date.now();
          await putGame(game);
          renderAll();
          showToast(`+${formatPlaytime(elapsed)} em ${game.title}`);
        }
      }
    } catch {
      // Ignora estado inválido
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      finalizeSessionTimerIfNeeded();
    }
  });

  // --- Lançamento Seguro de Jogos ---
  async function launchGame(game) {
    const safeUrl = sanitizeUrl(game.url, true);
    if (!safeUrl) {
      showToast('Link inválido ou protocolo bloqueado por segurança.');
      return;
    }

    game.lastPlayed = Date.now();
    await putGame(game);
    startSessionTimer(game.id);
    renderAll();

    if (safeUrl.startsWith('http://') || safeUrl.startsWith('https://')) {
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
    } else {
      // intent:// ou esquemas nativos de emuladores/apps
      window.location.href = safeUrl;
    }
  }

  // --- Renderização Segura (Sem innerHTML) ---
  function renderHero(filteredGames) {
    const hero = document.getElementById('hero-section');
    const source = filteredGames.length > 0 ? filteredGames : allGames;
    if (source.length === 0) {
      hero.classList.add('hidden');
      featuredGameId = null;
      return;
    }

    const sorted = [...source].sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));
    const game = sorted[0];
    featuredGameId = game.id;

    hero.classList.remove('hidden');
    document.getElementById('hero-platform').textContent = game.platform;
    document.getElementById('hero-title').textContent = game.title;
    document.getElementById('hero-meta').textContent = `${game.status} • Tempo: ${formatPlaytime(game.playtimeMs)}`;

    const backdrop = document.getElementById('hero-backdrop');
    if (game.cover) {
      backdrop.style.backgroundImage = `url("${game.cover.replace(/"/g, '%22')}")`;
    } else {
      backdrop.style.backgroundImage = 'linear-gradient(135deg, #1e1b4b, #0f172a)';
    }
  }

  function createGameCard(game) {
    const card = document.createElement('article');
    card.className = 'game-card';
    card.setAttribute('tabindex', '0');

    const coverBox = document.createElement('div');
    coverBox.className = 'card-cover';

    if (game.cover) {
      const img = document.createElement('img');
      img.src = game.cover;
      img.alt = game.title;
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.onerror = () => {
        img.remove();
        const fallback = document.createElement('span');
        fallback.className = 'cover-placeholder';
        fallback.textContent = game.title.slice(0, 2);
        coverBox.appendChild(fallback);
      };
      coverBox.appendChild(img);
    } else {
      const fallback = document.createElement('span');
      fallback.className = 'cover-placeholder';
      fallback.textContent = game.title.slice(0, 2);
      coverBox.appendChild(fallback);
    }

    const platBadge = document.createElement('span');
    platBadge.className = 'card-platform';
    platBadge.textContent = game.platform;
    coverBox.appendChild(platBadge);

    const body = document.createElement('div');
    body.className = 'card-body';

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = game.title;

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    meta.textContent = `${game.status} • ${formatPlaytime(game.playtimeMs)}`;

    body.appendChild(title);
    body.appendChild(meta);
    card.appendChild(coverBox);
    card.appendChild(body);

    card.addEventListener('click', () => launchGame(game));
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openGameModal(game);
    });

    return card;
  }

  function renderAll() {
    const q = searchQuery.toLowerCase();
    const filtered = allGames.filter(g => {
      const matchPlat = activePlatform === 'Todos' || g.platform === activePlatform;
      const matchQuery = !q ||
        g.title.toLowerCase().includes(q) ||
        (g.tags && g.tags.toLowerCase().includes(q));
      return matchPlat && matchQuery;
    }).sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));

    renderHero(filtered);

    const grid = document.getElementById('games-grid');
    grid.replaceChildren();

    const countEl = document.getElementById('game-count');
    countEl.textContent = `${filtered.length} ${filtered.length === 1 ? 'jogo' : 'jogos'}`;

    const empty = document.getElementById('empty-state');
    if (filtered.length === 0) {
      empty.classList.remove('hidden');
    } else {
      empty.classList.add('hidden');
      const frag = document.createDocumentFragment();
      filtered.forEach(g => frag.appendChild(createGameCard(g)));
      grid.appendChild(frag);
    }
  }

  // --- Modais e Eventos ---
  const gameModal = document.getElementById('game-modal');
  const gameForm = document.getElementById('game-form');
  const backupModal = document.getElementById('backup-modal');

  function openGameModal(game = null) {
    document.getElementById('modal-title').textContent = game ? 'Editar Jogo' : 'Adicionar Jogo';
    document.getElementById('game-id').value = game ? game.id : '';
    document.getElementById('game-title').value = game ? game.title : '';
    document.getElementById('game-platform').value = game ? game.platform : 'Android';
    document.getElementById('game-status').value = game ? game.status : 'Jogando';
    document.getElementById('game-url').value = game ? game.url : '';
    document.getElementById('game-cover').value = game ? game.cover : '';
    document.getElementById('game-tags').value = game ? game.tags : '';

    const delBtn = document.getElementById('btn-delete-game');
    if (game) delBtn.classList.remove('hidden');
    else delBtn.classList.add('hidden');

    gameModal.showModal();
  }

  function setupEvents() {
    document.getElementById('btn-add-game').addEventListener('click', () => openGameModal());
    document.getElementById('empty-add-btn').addEventListener('click', () => openGameModal());
    document.getElementById('close-game-modal').addEventListener('click', () => gameModal.close());
    document.getElementById('cancel-game-modal').addEventListener('click', () => gameModal.close());

    document.getElementById('hero-play-btn').addEventListener('click', () => {
      const game = allGames.find(g => g.id === featuredGameId);
      if (game) launchGame(game);
    });

    document.getElementById('hero-edit-btn').addEventListener('click', () => {
      const game = allGames.find(g => g.id === featuredGameId);
      if (game) openGameModal(game);
    });

    document.getElementById('search-input').addEventListener('input', (e) => {
      searchQuery = sanitizeText(e.target.value, 80);
      renderAll();
    });

    document.getElementById('platform-filters').addEventListener('click', (e) => {
      const btn = e.target.closest('.pill');
      if (!btn) return;
      document.querySelectorAll('.pill').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      activePlatform = btn.dataset.platform || 'Todos';
      renderAll();
    });

    gameForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const existingId = document.getElementById('game-id').value;
      const existing = allGames.find(g => g.id === existingId);

      const candidate = validateGameSchema({
        id: existingId || crypto.randomUUID(),
        title: document.getElementById('game-title').value,
        platform: document.getElementById('game-platform').value,
        status: document.getElementById('game-status').value,
        url: document.getElementById('game-url').value,
        cover: document.getElementById('game-cover').value,
        tags: document.getElementById('game-tags').value,
        playtimeMs: existing ? existing.playtimeMs : 0,
        lastPlayed: existing ? existing.lastPlayed : Date.now()
      });

      if (!candidate) {
        showToast('Verifique o nome e o link (protocolo não permitido).');
        return;
      }

      await putGame(candidate);
      allGames = await getAllGames();
      gameModal.close();
      renderAll();
      showToast('Jogo salvo!');
    });

    document.getElementById('btn-delete-game').addEventListener('click', async () => {
      const id = document.getElementById('game-id').value;
      if (!id) return;
      await deleteGameFromDB(id);
      allGames = await getAllGames();
      gameModal.close();
      renderAll();
      showToast('Jogo removido.');
    });

    // Backup JSON
    document.getElementById('btn-backup').addEventListener('click', () => {
      document.getElementById('backup-status').textContent = '';
      backupModal.showModal();
    });
    document.getElementById('close-backup-modal').addEventListener('click', () => backupModal.close());

    document.getElementById('btn-export-json').addEventListener('click', () => {
      const data = JSON.stringify({ version: 1, exportedAt: Date.now(), games: allGames }, null, 2);
      const blob = new Blob([data], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `vortex-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      document.getElementById('backup-status').textContent = 'Backup exportado com sucesso!';
    });

    document.getElementById('input-import-json').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      if (file.size > 5 * 1024 * 1024) {
        document.getElementById('backup-status').textContent = 'Arquivo muito grande (máx. 5MB).';
        return;
      }

      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.games) ? parsed.games : null);
        if (!list) throw new Error('Formato inválido');

        let imported = 0;
        for (const item of list) {
          const valid = validateGameSchema(item);
          if (valid) {
            await putGame(valid);
            imported++;
          }
        }
        allGames = await getAllGames();
        renderAll();
        document.getElementById('backup-status').textContent = `${imported} jogo(s) importado(s) com segurança!`;
      } catch {
        document.getElementById('backup-status').textContent = 'JSON inválido ou corrompido.';
      } finally {
        e.target.value = '';
      }
    });
  }

  // --- Inicialização ---
  async function init() {
    db = await openDB();
    allGames = await getAllGames();
    setupEvents();
    renderAll();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  init();
})();
