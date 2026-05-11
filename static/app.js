const app = document.getElementById('app');
let dashboardTimer = null;
let gameTimer = null;

async function api(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function modelName(models, id) {
  return models.find((m) => m.id === id)?.display_name || id;
}

function fmtMs(ms) {
  if (ms == null) return '进行中';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function clearTimers() {
  if (dashboardTimer) clearInterval(dashboardTimer);
  if (gameTimer) clearInterval(gameTimer);
  dashboardTimer = null;
  gameTimer = null;
}

async function renderDashboard() {
  clearTimers();
  app.innerHTML = '<div class="page"><div class="pill">加载中</div></div>';
  await drawDashboard();
  dashboardTimer = setInterval(drawDashboard, 2000);
}

async function drawDashboard() {
  const data = await api('/api/dashboard');
  const { tournament, models, stats, pairings } = data;
  const statMap = new Map(stats.map((s) => [s.model_id, s]));
  const sorted = [...models].sort((a, b) => {
    const sa = statMap.get(a.id) || {};
    const sb = statMap.get(b.id) || {};
    return (sb.points || 0) - (sa.points || 0) || a.sort_order - b.sort_order;
  });
  app.innerHTML = `
    <div class="page">
      <div class="topbar">
        <div>
          <h1 class="title">AI 五子棋竞标赛</h1>
          <p class="subtitle">${tournament.finished_games}/${tournament.total_games} 局完成，每组对阵 10 局</p>
        </div>
        <span class="pill">${tournament.status === 'finished' ? '对局结束' : '正在对局'}</span>
      </div>
      <section class="matrix-wrap">
        ${matrix(models, pairings)}
      </section>
      <section class="ranking-section">
        <h2 class="section-title">模型排行榜</h2>
        <div class="score-list">
          ${sorted.map((model, index) => scoreCard(model, statMap.get(model.id), index)).join('')}
        </div>
      </section>
    </div>
  `;
  document.querySelectorAll('[data-pairing]').forEach((el) => {
    el.addEventListener('click', () => openPairingModal(el.dataset.pairing));
  });
}

function scoreCard(model, stat = {}, index) {
  return `
    <article class="score-card">
      <div class="score-rank">#${index + 1}</div>
      <div class="score-name">${model.display_name}<span>${model.provider_type}</span></div>
      <div class="score-meta">
        <span>${stat.points || 0} 分</span>
        <span>${stat.wins || 0} 胜</span>
        <span>${stat.draws || 0} 平</span>
        <span>${stat.losses || 0} 负</span>
      </div>
    </article>
  `;
}

function matrix(models, pairings) {
  const pairMap = new Map();
  pairings.forEach((p) => {
    pairMap.set(`${p.model_a_id}|${p.model_b_id}`, p);
  });
  const columns = `minmax(72px, 1.2fr) repeat(${models.length}, minmax(48px, 1fr))`;
  const cells = [`<div class="corner"></div>`, ...models.map((m) => `<div class="model-label">${m.display_name}</div>`)];
  for (const row of models) {
    cells.push(`<div class="model-label">${row.display_name}</div>`);
    for (const col of models) {
      if (row.id === col.id) {
        cells.push('<div class="cell disabled"><span class="score-text">-</span></div>');
        continue;
      }
      const p = pairMap.get(`${row.id}|${col.id}`);
      if (!p) {
        cells.push('<div class="cell disabled"><span class="score-text">?</span></div>');
        continue;
      }
      const wins = row.id === p.model_a_id ? p.model_a_wins : p.model_b_wins;
      const losses = row.id === p.model_a_id ? p.model_b_wins : p.model_a_wins;
      const cellClass = ['cell'];
      if (p.failures > 0) cellClass.push('has-failure');
      if (p.status === 'running') cellClass.push('running');
      if (p.status === 'waiting' && p.games_finished === 0) cellClass.push('not-started');
      cells.push(`
        <button class="${cellClass.join(' ')}" data-pairing="${p.id}">
          <span class="score-text">${wins}:${losses}</span>
        </button>
      `);
    }
  }
  return `<div class="matrix" style="grid-template-columns:${columns}">${cells.join('')}</div>`;
}

function statusText(status) {
  return { waiting: '等待对局', running: '正在对局', finished: '对局结束' }[status] || status;
}

async function openPairingModal(pairingId) {
  const data = await api(`/api/pairings/${pairingId}`);
  const dash = await api('/api/dashboard');
  const models = dash.models;
  const modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.innerHTML = `
    <div class="modal">
      <div class="modal-head">
        <h2>${modelName(models, data.pairing.model_a_id)} vs ${modelName(models, data.pairing.model_b_id)}</h2>
        <button class="close-btn">关闭</button>
      </div>
      ${data.games.map((g) => `
        <button class="game-row" data-game="${g.id}">
          <strong>第 ${g.game_index} 局</strong>
          <span>黑：${modelName(models, g.black_model_id)}<br>白：${modelName(models, g.white_model_id)}</span>
          <span>${statusText(g.status)}<br>${resultText(g, models)}</span>
        </button>
      `).join('')}
    </div>
  `;
  document.body.appendChild(modal);
  modal.querySelector('.close-btn').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', (event) => {
    if (event.target === modal) modal.remove();
  });
  modal.querySelectorAll('[data-game]').forEach((el) => {
    el.addEventListener('click', () => {
      location.href = `/game?id=${el.dataset.game}`;
    });
  });
}

function resultText(game, models) {
  if (game.status !== 'finished') return '';
  if (game.result === 'draw') return '平局';
  if (game.result === 'failed') return `异常：${modelName(models, game.failure_model_id)}（不计分）`;
  return `胜：${modelName(models, game.winner_model_id)}`;
}

async function renderGame() {
  clearTimers();
  await drawGame();
  gameTimer = setInterval(drawGame, 2000);
}

async function drawGame() {
  const id = new URLSearchParams(location.search).get('id');
  if (!id) {
    location.href = '/';
    return;
  }
  const data = await api(`/api/games/${id}`);
  const { game, moves, models, reasoning = [] } = data;
  const byPos = new Map(moves.map((m) => [`${m.x},${m.y}`, m]));
  const currentModelId = game.current_turn === 'black' ? game.black_model_id : game.white_model_id;
  const currentMoveNumber = moves.length + 1;
  const currentThinking = reasoning
    .filter((r) => r.move_number === currentMoveNumber && r.model_id === currentModelId)
    .map((r) => r.content)
    .join('');
  const reasoningMap = new Map();
  reasoning.forEach((r) => reasoningMap.set(`${r.move_number}|${r.model_id}`, r.content));
  const recordRows = [...moves].reverse().map((m) => {
    const rContent = reasoningMap.get(`${m.move_number}|${m.model_id}`) || '';
    const ij = (m.invalid_json_count || 0);
    const im = (m.invalid_move_count || 0);
    const hasError = ij > 0 || im > 0;
    const errorParts = [];
    if (ij > 0) errorParts.push(`${ij} 次输出不合法，扣 ${ij * 5} 分`);
    if (im > 0) errorParts.push(`${im} 次违规落子，扣 ${im * 3} 分`);
    const errorHtml = hasError ? `<span class="move-error" title="${errorParts.join('；')}">&#x26A0;</span>` : '';
    return `<div class="move-line clickable" data-move-reasoning="${rContent ? escapeHtml(rContent) : ''}" data-move-info="#${m.move_number} ${modelName(models, m.model_id)} ${m.stone === 'black' ? '黑棋' : '白棋'} (${m.x}, ${m.y})">
      <strong>#${m.move_number}</strong>
      <span><span class="stone-dot ${m.stone}"></span>${modelName(models, m.model_id)} 落子 (${m.x}, ${m.y})${errorHtml}<br><span class="thinking-inline muted">${rContent ? (rContent.length > 64 ? '...' + escapeHtml(rContent.slice(-64)) : escapeHtml(rContent)) : '无思考过程'}</span></span>
      <span>${fmtMs(m.decision_ms)}</span>
    </div>`;
  });
  if (game.status === 'running') {
    recordRows.unshift(`
      <div class="move-line thinking clickable" ${currentThinking ? `data-move-reasoning="${escapeHtml(currentThinking)}" data-move-info="#${currentMoveNumber} ${modelName(models, currentModelId)} ${game.current_turn === 'black' ? '黑棋' : '白棋'}"` : ''}>
        <strong>#${currentMoveNumber}</strong>
        <span><span class="stone-dot ${game.current_turn}"></span>${modelName(models, currentModelId)}<br><span class="thinking-inline">${currentThinking ? (currentThinking.length > 64 ? '...' + escapeHtml(currentThinking.slice(-64)) : escapeHtml(currentThinking)) : '等待思考...'}</span></span>
        <span>进行中</span>
      </div>
    `);
  }
  app.innerHTML = `
    <div class="page">
      <div class="topbar">
        <div>
          <h1 class="title">第 ${game.game_index} 局</h1>
          <p class="subtitle"><span class="stone-dot black"></span>${modelName(models, game.black_model_id)} <span class="muted">vs</span> <span class="stone-dot white"></span>${modelName(models, game.white_model_id)}</p>
        </div>
        <a class="pill" href="/">返回 Dashboard</a>
      </div>
      <section class="detail-layout">
        <div class="board-wrap">
          <div class="board-y-labels">
            ${Array.from({ length: 15 }, (_, y) => `<div>${y}</div>`).join('')}
          </div>
          <div>
            <div class="board-x-labels">
              ${Array.from({ length: 15 }, (_, x) => `<div>${x}</div>`).join('')}
            </div>
            <div class="board">
              ${Array.from({ length: 225 }, (_, i) => {
                const x = i % 15;
                const y = Math.floor(i / 15);
                const move = byPos.get(`${x},${y}`);
                return `<div class="point">${move ? `<div class="stone ${move.stone}">${move.move_number}</div>` : ''}</div>`;
              }).join('')}
            </div>
          </div>
        </div>
        <aside class="record">
          <div class="record-head">
            <h2>${statusText(game.status)}</h2>
            <p class="muted">${resultText(game, models) || `当前回合：${game.current_turn === 'black' ? '黑棋' : '白棋'}`}</p>
            ${game.result === 'failed' && game.failure_reason ? `<div class="failure-reason"><strong>异常原因</strong><br>${game.failure_reason}</div>` : ''}
            ${game.result === 'failed' ? `
              <button class="retry-btn" data-continue="${game.id}">继续对局</button>
              <button class="retry-btn" data-retry="${game.id}">重新对局</button>
            ` : ''}
          </div>
          <div class="move-scroll">
            ${recordRows.join('') || '<p class="muted">等待第一步落子。</p>'}
          </div>
        </aside>
      </section>
    </div>
  `;
  document.querySelectorAll('.thinking-inline').forEach((el) => {
    el.addEventListener('click', () => {
      if (!currentThinking) return;
      const overlay = document.createElement('div');
      overlay.className = 'thinking-overlay';
      overlay.innerHTML = `<div class="thinking-modal"><div class="thinking-modal-head"><span>#${currentMoveNumber} ${modelName(models, currentModelId)} 思考过程</span><button class="thinking-modal-close">&times;</button></div><div class="thinking-modal-body">${escapeHtml(currentThinking)}</div></div>`;
      document.body.appendChild(overlay);
      overlay.querySelector('.thinking-modal-close').onclick = () => overlay.remove();
      overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
    });
  });
  document.querySelectorAll('[data-move-reasoning]').forEach((el) => {
    el.addEventListener('click', () => {
      const content = el.dataset.moveReasoning;
      const info = el.dataset.moveInfo;
      const overlay = document.createElement('div');
      overlay.className = 'thinking-overlay';
      overlay.innerHTML = `<div class="thinking-modal"><div class="thinking-modal-head"><span>${escapeHtml(info)} - 思考过程</span><button class="thinking-modal-close">&times;</button></div><div class="thinking-modal-body">${content ? escapeHtml(content) : '<span class="muted">无思考过程记录</span>'}</div></div>`;
      document.body.appendChild(overlay);
      overlay.querySelector('.thinking-modal-close').onclick = () => overlay.remove();
      overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
    });
  });
  const retry = document.querySelector('[data-retry]');
  if (retry) {
    retry.addEventListener('click', async () => {
      retry.disabled = true;
      retry.textContent = '已提交，等待重新对局';
      await fetch(`/api/games/${retry.dataset.retry}/retry`, { method: 'POST' });
      await drawGame();
    });
  }
  const continueGame = document.querySelector('[data-continue]');
  if (continueGame) {
    continueGame.addEventListener('click', async () => {
      continueGame.disabled = true;
      continueGame.textContent = '已提交，等待继续对局';
      await fetch(`/api/games/${continueGame.dataset.continue}/continue`, { method: 'POST' });
      await drawGame();
    });
  }
}

if (location.pathname === '/game') {
  renderGame();
} else {
  renderDashboard();
}
