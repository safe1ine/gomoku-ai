const app = document.getElementById('app');
let dashboardTimer = null;
let gameTimer = null;
let rankingSortMode = 'winrate';

async function api(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

async function postApi(path) {
  const res = await fetch(path, { method: 'POST' });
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
  dashboardTimer = setInterval(drawDashboard, 30000);
}

async function drawDashboard() {
  const data = await api('/api/dashboard');
  const { tournament, models, stats, pairings, games = [] } = data;
  const displayModels = [...models].sort((a, b) => a.display_name.localeCompare(b.display_name, 'en'));
  const gamesPerPairing = pairings[0]?.games_total || 0;
  const statMap = new Map(stats.map((s) => [s.model_id, s]));
  const failedGames = games.filter((g) => g.result === 'failed');
  const sorted = [...displayModels].sort((a, b) => {
    const sa = statMap.get(a.id) || {};
    const sb = statMap.get(b.id) || {};
    if (rankingSortMode === 'winrate') {
      const ga = (sa.wins || 0) + (sa.draws || 0) + (sa.losses || 0);
      const gb = (sb.wins || 0) + (sb.draws || 0) + (sb.losses || 0);
      const ra = ga ? (sa.wins || 0) / ga : 0;
      const rb = gb ? (sb.wins || 0) / gb : 0;
      return rb - ra || (sb.points || 0) - (sa.points || 0) || a.sort_order - b.sort_order;
    }
    return (sb.points || 0) - (sa.points || 0) || a.sort_order - b.sort_order;
  });
  app.innerHTML = `
    <div class="page">
      <div class="topbar">
        <div>
          <h1 class="title">AI 五子棋锦标赛</h1>
          <p class="subtitle">${tournament.finished_games}/${tournament.total_games} 局完成,每组对阵 ${gamesPerPairing} 局</p>
        </div>
        <div class="top-actions">
          ${failedGames.length ? `<button class="pill error-btn" type="button">错误 ${failedGames.length}</button>` : ''}
          <button class="pill rules-btn" type="button">比赛规则</button>
          <span class="pill">${tournament.status === 'finished' ? '对局结束' : '正在对局'}</span>
        </div>
      </div>
      <section class="matrix-wrap">
          ${matrix(displayModels, pairings)}
      </section>
      <section class="ranking-section">
        <div class="section-head">
          <h2 class="section-title">模型排行榜</h2>
          <div class="ranking-sort" role="group" aria-label="排行榜排序方式">
            <button class="sort-btn ${rankingSortMode === 'points' ? 'active' : ''}" type="button" data-sort="points">按得分排名</button>
            <button class="sort-btn ${rankingSortMode === 'winrate' ? 'active' : ''}" type="button" data-sort="winrate">按胜率排名</button>
          </div>
        </div>
        <div class="score-list">
          ${sorted.map((model, index) => scoreCard(model, statMap.get(model.id), index, games, displayModels)).join('')}
        </div>
      </section>
    </div>
  `;
  document.querySelectorAll('[data-pairing]').forEach((el) => {
    el.addEventListener('click', () => openPairingModal(el.dataset.pairing));
  });
  document.querySelectorAll('.stat-clickable').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      el.closest('.score-actions-menu')?.removeAttribute('open');
      openStatModal(el.dataset.statType, el.dataset.modelId, games, models);
    });
  });
  document.addEventListener('click', closeScoreMenus);
  document.querySelectorAll('[data-sort]').forEach((el) => {
    el.addEventListener('click', async () => {
      rankingSortMode = el.dataset.sort;
      await drawDashboard();
    });
  });
  document.querySelector('.rules-btn')?.addEventListener('click', openRulesModal);
  document.querySelector('.error-btn')?.addEventListener('click', () => openErrorsModal(failedGames));
}

function closeScoreMenus(event) {
  document.querySelectorAll('.score-actions-menu[open]').forEach((el) => {
    if (!event || !el.contains(event.target)) el.removeAttribute('open');
  });
}

function openErrorsModal(failedGames) {
  const modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.innerHTML = `
    <div class="modal errors-modal">
      <div class="modal-head">
        <h2>错误处理</h2>
        <button class="close-btn">关闭</button>
      </div>
      <p class="error-summary">当前有 ${failedGames.length} 局异常失败.</p>
      <div class="error-actions">
        <button class="retry-btn continue-all-btn" type="button">全部重试</button>
        <button class="retry-btn retry-all-btn" type="button">全部重新对局</button>
      </div>
      <p class="error-help">全部重试会保留已有落子,从失败点继续.全部重新对局会清空异常局,从第一手重新开始.</p>
    </div>
  `;
  document.body.appendChild(modal);
  modal.querySelector('.close-btn').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', (event) => {
    if (event.target === modal) modal.remove();
  });
  modal.querySelector('.continue-all-btn').addEventListener('click', async () => {
    await postApi('/api/errors/continue');
    modal.remove();
    await drawDashboard();
  });
  modal.querySelector('.retry-all-btn').addEventListener('click', async () => {
    await postApi('/api/errors/retry');
    modal.remove();
    await drawDashboard();
  });
}

function openRulesModal() {
  const modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.innerHTML = `
    <div class="modal rules-modal">
      <div class="modal-head">
        <h2>比赛规则</h2>
        <button class="close-btn">关闭</button>
      </div>
      <div class="rules-content">
        <section>
          <h3>对阵方式</h3>
          <p>每两个模型进行双向对阵:A vs B 时 A 执黑,B 执白;B vs A 时 B 执黑,A 执白.每组固定方向进行 5 局.</p>
        </section>
        <section>
          <h3>棋局规则</h3>
          <p>棋盘为 15 x 15,黑棋先手.任意一方横向,纵向或斜向连成五子即获胜.棋盘下满且无人连五则判为平局.</p>
        </section>
        <section>
          <h3>基础计分</h3>
          <p>执黑获胜得 15 分,执白获胜得 20 分,平局双方各得 10 分.</p>
        </section>
        <section>
          <h3>负局安慰分</h3>
          <p>白棋落败按总步数给 0 到 5 分:15 步内 0 分,16-20 步 1 分,21-24 步 2 分,25-28 步 3 分,29-30 步 4 分,31 步起 5 分.</p>
          <p>黑棋落败按总步数给 0 到 5 分:20 步内 0 分,21-25 步 1 分,26-29 步 2 分,30-33 步 3 分,34-35 步 4 分,36 步起 5 分.</p>
        </section>
        <section>
          <h3>异常扣分</h3>
          <p>模型返回 JSON 格式不合法,每次扣 5 分;返回已占用或越界位置,每次扣 3 分.</p>
        </section>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  modal.querySelector('.close-btn').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', (event) => {
    if (event.target === modal) modal.remove();
  });
}

function scoreCard(model, stat = {}, index, games = [], models = []) {
  const mid = model.id;
  const modelGames = games.filter((g) => g.black_model_id === mid || g.white_model_id === mid);
  const wins = modelGames.filter((g) => g.winner_model_id === mid);
  const draws = modelGames.filter((g) => g.result === 'draw');
  const losses = modelGames.filter((g) => g.status === 'finished' && g.winner_model_id && g.winner_model_id !== mid && g.result !== 'failed');
  function calcPointsDetail() {
    let pts = 0;
    const details = [];
    modelGames.forEach((g) => {
      const isBlack = g.black_model_id === mid;
      if (g.result === 'draw') {
        pts += 10;
        details.push({ type: '平局', points: 10, game_index: g.game_index });
      } else if (g.winner_model_id === mid) {
        const p = isBlack ? 15 : 20;
        pts += p;
        details.push({ type: isBlack ? '执黑胜' : '执白胜', points: p, game_index: g.game_index });
      } else if (g.status === 'finished' && g.result !== 'failed' && g.winner_model_id) {
        const tm = g.total_moves || 0;
        const loserIsBlack = g.black_model_id === mid;
        const offset = loserIsBlack ? 5 : 0;
        let lp = 0;
        if (tm <= 15 + offset) lp = 0;
        else if (tm <= 20 + offset) lp = 1;
        else if (tm <= 24 + offset) lp = 2;
        else if (tm <= 28 + offset) lp = 3;
        else if (tm <= 30 + offset) lp = 4;
        else lp = 5;
        pts += lp;
        if (lp > 0) details.push({ type: '负局安慰', points: lp, game_index: g.game_index, moves: tm });
      }
    });
    try {
      const ij = JSON.parse(g.invalid_json_count || '{}');
      const im = JSON.parse(g.invalid_move_count || '{}');
    } catch {}
    let totalPenalty = 0;
    modelGames.forEach((g) => {
      let ijObj = {}, imObj = {};
      try { ijObj = JSON.parse(g.invalid_json_count || '{}'); } catch {}
      try { imObj = JSON.parse(g.invalid_move_count || '{}'); } catch {}
      const ijCount = ijObj[mid] || 0;
      const imCount = imObj[mid] || 0;
      const penalty = ijCount * 5 + imCount * 3;
      if (penalty > 0) {
        totalPenalty += penalty;
        const parts = [];
        if (ijCount) parts.push(`${ijCount}次非法JSON`);
        if (imCount) parts.push(`${imCount}次违规落子`);
        details.push({ type: '扣分', points: -penalty, game_index: g.game_index, reason: parts.join(',') });
      }
    });
    pts -= totalPenalty;
    return { total: pts, details };
  }
  const pointDetail = calcPointsDetail();
  return `
    <article class="score-card">
      <div class="score-rank">#${index + 1}</div>
      <div class="score-main">
        <div class="score-name">${model.display_name}</div>
        <details class="score-actions-menu">
          <summary>${stat.points || 0} 分</summary>
          <div class="score-actions-list">
            <button class="stat-clickable" type="button" data-stat-type="points" data-model-id="${mid}">${stat.points || 0} 分</button>
            <button class="stat-clickable" type="button" data-stat-type="wins" data-model-id="${mid}">${stat.wins || 0} 胜</button>
            <button class="stat-clickable" type="button" data-stat-type="draws" data-model-id="${mid}">${stat.draws || 0} 平</button>
            <button class="stat-clickable" type="button" data-stat-type="losses" data-model-id="${mid}">${stat.losses || 0} 负</button>
          </div>
        </details>
      </div>
      <div class="score-meta">
        <span class="stat-clickable" data-stat-type="points" data-model-id="${mid}">${stat.points || 0} 分</span>
        <span class="stat-clickable" data-stat-type="wins" data-model-id="${mid}">${stat.wins || 0} 胜</span>
        <span class="stat-clickable" data-stat-type="draws" data-model-id="${mid}">${stat.draws || 0} 平</span>
        <span class="stat-clickable" data-stat-type="losses" data-model-id="${mid}">${stat.losses || 0} 负</span>
      </div>
    </article>
  `;
}

function matrix(models, pairings) {
  const pairMap = new Map();
  pairings.forEach((p) => {
    pairMap.set(`${p.model_a_id}|${p.model_b_id}`, p);
  });
  const columns = "minmax(108px, 1.2fr) repeat(" + models.length + ", minmax(48px, 1fr))";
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

async function openStatModal(type, modelId, games, models) {
  const mid = modelId;
  const mName = modelName(models, mid);
  const modelGames = games.filter((g) => g.black_model_id === mid || g.white_model_id === mid);
  let title = '';
  let rows = '';
  if (type === 'points') {
    title = `${mName} 得分明细`;
    let pts = 0;
    const lines = [];
    modelGames.forEach((g) => {
      const isBlack = g.black_model_id === mid;
      const opponent = g.black_model_id === mid ? g.white_model_id : g.black_model_id;
      const colorDot = `<span class="stone-dot ${isBlack ? 'black' : 'white'}"></span>`;
      const matchText = `${colorDot}${mName} vs ${modelName(models, opponent)}`;
      if (g.result === 'draw') {
        pts += 10;
        lines.push(`<div class="stat-row clickable" data-game-id="${g.id}"><span>${matchText} 平局</span><span class="stat-plus">+10</span></div>`);
      } else if (g.winner_model_id === mid) {
        const p = isBlack ? 15 : 20;
        pts += p;
        lines.push(`<div class="stat-row clickable" data-game-id="${g.id}"><span>${matchText} ${isBlack ? '执黑胜' : '执白胜'}</span><span class="stat-plus">+${p}</span></div>`);
      } else if (g.status === 'finished' && g.result !== 'failed' && g.winner_model_id) {
        const tm = g.total_moves || 0;
        const loserIsBlack = g.black_model_id === mid;
        const offset = loserIsBlack ? 5 : 0;
        let lp = 0;
        if (tm <= 15 + offset) lp = 0;
        else if (tm <= 20 + offset) lp = 1;
        else if (tm <= 24 + offset) lp = 2;
        else if (tm <= 28 + offset) lp = 3;
        else if (tm <= 30 + offset) lp = 4;
        else lp = 5;
        pts += lp;
        if (lp > 0) lines.push(`<div class="stat-row clickable" data-game-id="${g.id}"><span>${matchText} ${isBlack ? '执黑负' : '执白负'} 安慰分(${tm}步)</span><span class="stat-plus">+${lp}</span></div>`);
      }
    });
    modelGames.forEach((g) => {
      let ijObj = {}, imObj = {};
      try { ijObj = JSON.parse(g.invalid_json_count || '{}'); } catch {}
      try { imObj = JSON.parse(g.invalid_move_count || '{}'); } catch {}
      const ijCount = ijObj[mid] || 0;
      const imCount = imObj[mid] || 0;
      const penalty = ijCount * 5 + imCount * 3;
      if (penalty > 0) {
        pts -= penalty;
        const parts = [];
        if (ijCount) parts.push(`${ijCount}次非法JSON`);
        if (imCount) parts.push(`${imCount}次违规落子`);
        const opponent = g.black_model_id === mid ? g.white_model_id : g.black_model_id;
        const isBlack = g.black_model_id === mid;
        const colorDot = `<span class="stone-dot ${isBlack ? 'black' : 'white'}"></span>`;
        lines.push(`<div class="stat-row clickable" data-game-id="${g.id}"><span>${colorDot}${mName} vs ${modelName(models, opponent)} ${parts.join(',')}</span><span class="stat-minus">-${penalty}</span></div>`);
      }
    });
    rows = lines.join('') || '<div class="stat-row">暂无得分记录</div>';
    rows += `<div class="stat-row stat-total"><span>合计</span><span>${pts} 分</span></div>`;
  } else {
    const filtered = modelGames.filter((g) => {
      if (type === 'wins') return g.winner_model_id === mid;
      if (type === 'draws') return g.result === 'draw';
      if (type === 'losses') return g.status === 'finished' && g.winner_model_id && g.winner_model_id !== mid && g.result !== 'failed';
      return false;
    });
    const label = { wins: '胜', draws: '平', losses: '负' }[type];
    title = `${mName} ${label}局列表`;
    if (filtered.length === 0) {
      rows = '<div class="stat-row">暂无记录</div>';
    } else {
      rows = filtered.map((g) => {
        const opponent = g.black_model_id === mid ? g.white_model_id : g.black_model_id;
        const isBlack = g.black_model_id === mid;
        const colorDot = `<span class="stone-dot ${isBlack ? 'black' : 'white'}"></span>`;
        const tm = g.total_moves || 0;
        let points = 0;
        let reason = '';
        if (type === 'wins') {
          points = isBlack ? 15 : 20;
          reason = `${colorDot}${mName} vs ${modelName(models, opponent)} ${isBlack ? '执黑胜' : '执白胜'}(${tm}步)`;
        } else if (type === 'draws') {
          points = 10;
          reason = `${colorDot}${mName} vs ${modelName(models, opponent)} ${isBlack ? '执黑' : '执白'}平局(${tm}步)`;
        } else {
          const offset = isBlack ? 5 : 0;
          if (tm <= 15 + offset) points = 0;
          else if (tm <= 20 + offset) points = 1;
          else if (tm <= 24 + offset) points = 2;
          else if (tm <= 28 + offset) points = 3;
          else if (tm <= 30 + offset) points = 4;
          else points = 5;
          reason = `${colorDot}${mName} vs ${modelName(models, opponent)} ${isBlack ? '执黑负' : '执白负'}(${tm}步)`;
        }
        return `<div class="stat-row clickable" data-game-id="${g.id}"><span>${reason}</span><span class="${points > 0 ? 'stat-plus' : ''}">+${points}</span></div>`;
      }).join('');
    }
  }
  const modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.innerHTML = `
    <div class="modal">
      <div class="modal-head">
        <h2>${title}</h2>
        <button class="close-btn">关闭</button>
      </div>
      ${rows}
    </div>
  `;
  document.body.appendChild(modal);
  modal.querySelector('.close-btn').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  modal.querySelectorAll('[data-game-id]').forEach((el) => {
    el.addEventListener('click', () => { location.href = `/game?id=${el.dataset.gameId}`; });
  });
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
      ${data.games.map((g) => {
        let colorClass = 'game-status-finished';
        if (g.status === 'waiting') colorClass = 'game-status-waiting';
        else if (g.status === 'running') colorClass = 'game-status-running';
        if (g.result === 'failed') colorClass = 'game-status-failed';
        return `
        <button class="game-row ${colorClass}" data-game="${g.id}">
          <strong>第 ${g.game_index} 局</strong>
          <span>黑:${modelName(models, g.black_model_id)}<br>白:${modelName(models, g.white_model_id)}</span>
          <span>${statusText(g.status)}<br>${resultText(g, models)}</span>
        </button>`;
      }).join('')}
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
  if (game.result === 'failed') return `异常:${modelName(models, game.failure_model_id)}(不计分)`;
  return `胜:${modelName(models, game.winner_model_id)}`;
}

function openErrorDetailsModal(errors, game, models) {
  const rows = errors.length ? errors.map((err) => `
    <section class="error-detail-card">
      <h3>#${err.move_number} 第 ${err.attempt} 次尝试 · ${modelName(models, err.model_id)}</h3>
      <p><strong>类型:</strong>${escapeHtml(errorTypeText(err.error_type))}</p>
      <p><strong>错误:</strong>${escapeHtml(err.error_message)}</p>
      <pre>${err.raw_output ? escapeHtml(err.raw_output) : '无原始输出记录'}</pre>
    </section>
  `).join('') : `
    <section class="error-detail-card">
      <h3>暂无详细错误记录</h3>
      <p>这局异常发生在详细错误记录功能上线之前,当前只能看到已有异常原因.</p>
      <pre>${game.failure_reason ? escapeHtml(game.failure_reason) : '无异常原因记录'}</pre>
    </section>
  `;
  const overlay = document.createElement('div');
  overlay.className = 'thinking-overlay';
  overlay.innerHTML = `
    <div class="thinking-modal error-detail-modal">
      <div class="thinking-modal-head">
        <span>详细错误原因</span>
        <button class="thinking-modal-close">&times;</button>
      </div>
      <div class="thinking-modal-body error-detail-body">${rows}</div>
    </div>
  `;
  document.body.appendChild(overlay);
  overlay.querySelector('.thinking-modal-close').onclick = () => overlay.remove();
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) overlay.remove();
  });
}

function errorTypeText(type) {
  return {
    invalid_json: '输出不合法',
    invalid_move: '违规落子',
    empty_response: '空白响应',
    request_error: '请求异常',
    timeout: '请求超时',
  }[type] || type;
}

async function renderGame() {
  clearTimers();
  const params = new URLSearchParams(location.search);
  const id = params.get('id');
  if (!id) {
    location.href = '/';
    return;
  }
  const data = await api(`/api/games/${id}`);
  const { game, moves, models, reasoning = [], errors = [] } = data;
  const currentModelId = game.current_turn === 'black' ? game.black_model_id : game.white_model_id;
  const currentMoveNumber = moves.length + 1;
  const currentThinking = reasoning
    .filter((r) => r.move_number === currentMoveNumber && r.model_id === currentModelId)
    .map((r) => r.content)
    .join('');
  const reasoningMap = new Map();
  reasoning.forEach((r) => reasoningMap.set(`${r.move_number}|${r.model_id}`, r.content));
  let viewStep = moves.length;

  function drawBoard() {
    const visibleMoves = moves.slice(0, viewStep);
    const byPos = new Map(visibleMoves.map((m) => [`${m.x},${m.y}`, m]));
    const board = app.querySelector('.board');
    if (!board) return;
    board.innerHTML = Array.from({ length: 225 }, (_, i) => {
      const x = i % 15;
      const y = Math.floor(i / 15);
      const move = byPos.get(`${x},${y}`);
      return `<div class="point">${move ? `<div class="stone ${move.stone}">${move.move_number}</div>` : ''}</div>`;
    }).join('');
    const stepLabel = app.querySelector('.step-nav-label');
    if (stepLabel) stepLabel.textContent = viewStep === 0 ? '开局' : `第 ${viewStep} 步 / 共 ${moves.length} 步`;
    const prevBtn = app.querySelector('.step-nav-prev');
    const nextBtn = app.querySelector('.step-nav-next');
    if (prevBtn) prevBtn.disabled = viewStep <= 0;
    if (nextBtn) nextBtn.disabled = viewStep >= moves.length;
    const moveLines = app.querySelectorAll('.move-line');
    moveLines.forEach((el) => {
      const step = parseInt(el.dataset.step);
      if (!isNaN(step)) {
        el.classList.toggle('step-dimmed', step > viewStep);
      }
    });
  }

  const recordRows = [...moves].reverse().map((m) => {
    const rContent = reasoningMap.get(`${m.move_number}|${m.model_id}`) || '';
    const ij = (m.invalid_json_count || 0);
    const im = (m.invalid_move_count || 0);
    const hasError = ij > 0 || im > 0;
    const errorParts = [];
    if (ij > 0) errorParts.push(`${ij} 次输出不合法,扣 ${ij * 5} 分`);
    if (im > 0) errorParts.push(`${im} 次违规落子,扣 ${im * 3} 分`);
    const errorHtml = hasError ? `<span class="move-error" title="${errorParts.join(';')}">&#x26A0;</span>` : '';
    return `<div class="move-line clickable" data-step="${m.move_number}" data-move-reasoning="${rContent ? escapeHtml(rContent) : ''}" data-move-info="#${m.move_number} ${modelName(models, m.model_id)} ${m.stone === 'black' ? '黑棋' : '白棋'} (${m.x}, ${m.y})">
      <strong>#${m.move_number}</strong>
      <span><span class="stone-dot ${m.stone}"></span>${modelName(models, m.model_id)} 落子 (${m.x}, ${m.y})${errorHtml}<br><span class="thinking-inline muted">${rContent ? (rContent.length > 64 ? '...' + escapeHtml(rContent.slice(-64)) : escapeHtml(rContent)) : '无思考过程'}</span></span>
      <span>${fmtMs(m.decision_ms)}</span>
    </div>`;
  });
  if (game.status === 'running') {
    recordRows.unshift(`
      <div class="move-line thinking clickable" data-step="${currentMoveNumber}" ${currentThinking ? `data-move-reasoning="${escapeHtml(currentThinking)}" data-move-info="#${currentMoveNumber} ${modelName(models, currentModelId)} ${game.current_turn === 'black' ? '黑棋' : '白棋'}"` : ''}>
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
          <div class="board-x-labels">
            ${Array.from({ length: 15 }, (_, x) => `<div>${x}</div>`).join('')}
          </div>
          <div class="board-container">
            <div class="board-y-labels">
              ${Array.from({ length: 15 }, (_, y) => `<div>${y}</div>`).join('')}
            </div>
            <div class="board"></div>
          </div>
          <div class="step-nav">
            <button class="step-nav-prev" disabled>&larr;</button>
            <span class="step-nav-label">第 ${moves.length} 步 / 共 ${moves.length} 步</span>
            <button class="step-nav-next" disabled>&rarr;</button>
          </div>
        </div>
        <aside class="record">
          <div class="record-head">
            <div class="record-title-row">
              <h2>${statusText(game.status)}</h2>
              <p class="muted">${resultText(game, models) || `当前回合:${game.current_turn === 'black' ? '黑棋' : '白棋'}`}</p>
            </div>
            ${game.result === 'failed' && game.failure_reason ? `<button class="failure-reason" type="button" data-error-details="1"><strong>异常原因</strong><br>${escapeHtml(game.failure_reason)}<br><span class="failure-hint">点击查看详细错误</span></button>` : ''}
            ${game.result === 'failed' ? `
              <button class="retry-btn" data-continue="${game.id}">继续对局</button>
              <button class="retry-btn" data-retry="${game.id}">重新对局</button>
            ` : ''}
          </div>
          <div class="move-scroll">
            ${recordRows.join('') || '<p class="muted">等待第一步落子.</p>'}
          </div>
        </aside>
      </section>
    </div>
  `;
  app.querySelector('.step-nav-prev').addEventListener('click', () => { if (viewStep > 0) { viewStep--; drawBoard(); } });
  app.querySelector('.step-nav-next').addEventListener('click', () => { if (viewStep < moves.length) { viewStep++; drawBoard(); } });
  drawBoard();

  // 对局进行中时自动刷新
  if (game.status === 'running') {
    gameTimer = setInterval(async () => {
      const fresh = await api(`/api/games/${id}`);
      if (fresh.game.status !== 'running') {
        renderGame();
        return;
      }
      const freshMoves = fresh.moves;
      if (freshMoves.length > moves.length) {
        renderGame();
        return;
      }
      const freshReasoning = fresh.reasoning || [];
      const freshCurrentModelId = fresh.game.current_turn === 'black' ? fresh.game.black_model_id : fresh.game.white_model_id;
      const freshCurrentMoveNumber = freshMoves.length + 1;
      const freshCurrentThinking = freshReasoning
        .filter((r) => r.move_number === freshCurrentMoveNumber && r.model_id === freshCurrentModelId)
        .map((r) => r.content)
        .join('');
      // 更新当前思考行
      const thinkingLine = app.querySelector('.move-line.thinking');
      if (thinkingLine) {
        const thinkingInline = thinkingLine.querySelector('.thinking-inline');
        if (thinkingInline && freshCurrentThinking) {
          thinkingInline.textContent = freshCurrentThinking.length > 64 ? '...' + freshCurrentThinking.slice(-64) : freshCurrentThinking;
        }
      }
    }, 5000);
  }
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
  const errorDetails = document.querySelector('[data-error-details]');
  if (errorDetails) {
    errorDetails.addEventListener('click', () => openErrorDetailsModal(errors, game, models));
  }
  const retry = document.querySelector('[data-retry]');
  if (retry) {
    retry.addEventListener('click', async () => {
      retry.disabled = true;
      retry.textContent = '已提交,等待重新对局';
      await fetch(`/api/games/${retry.dataset.retry}/retry`, { method: 'POST' });
      await renderGame();
    });
  }
  const continueGame = document.querySelector('[data-continue]');
  if (continueGame) {
    continueGame.addEventListener('click', async () => {
      continueGame.disabled = true;
      continueGame.textContent = '已提交,等待继续对局';
      await fetch(`/api/games/${continueGame.dataset.continue}/continue`, { method: 'POST' });
      await renderGame();
    });
  }
}

if (location.pathname === '/game') {
  renderGame();
} else {
  renderDashboard();
}
