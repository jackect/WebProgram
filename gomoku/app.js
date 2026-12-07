import { createToast } from './toast.js';
import { EngineClient, CancelledError } from './client.js';
import { label, encodeMoves, decodeMoves, SOURCE } from './engine.js';

const $ = id => document.getElementById(id);
const canvas = $('board'), ctx = canvas.getContext('2d');
const CONTROLS = ['undo', 'hint', 'ai-move', 'import', 'export', 'time', 'position', 'book'];
// Preferences and the current game survive a reload. Storage may be unavailable
// (private mode, disabled), so every access is guarded.
const STORE = { book: 'gomoku.book', ai: 'gomoku.ai', time: 'gomoku.time', numbers: 'gomoku.numbers', moves: 'gomoku.moves' };
const stored = key => { try { return localStorage.getItem(STORE[key]); } catch { return null; } };
const save = (key, value) => { try { localStorage.setItem(STORE[key], value); } catch { /* not persistent */ } };
// render() runs on every state change: resolve each element once.
const ui = Object.fromEntries([...CONTROLS, 'board', 'status', 'engine-badge', 'move-count', 'turn-stone',
  'new-game', 'stop', 'numbers', 'source', 'log', 'notice', 'notice-message', 'notice-close', 'notice-announcement']
  .map(id => [id, $(id)]));
const sidebar = document.querySelector('.sidebar');
const logPanel = ui.log.closest('.log-panel');
const sideInputs = [...document.querySelectorAll('input[name="side"]')];
// Live regions re-announce on every text change, so skip identical writes.
const setText = (element, text) => { if (element.textContent !== text) element.textContent = text; };

// The picker selects the AI's colour; the human takes the other one.
const aiSide = () => human === 0 ? 0 : 3 - human;
const humanOfAi = ai => ai === 0 ? 0 : 3 - ai;
const savedAi = stored('ai'); // null when never stored; Number(null) would be 0 ("无")
let state = { moves: [], cells: new Array(225).fill(0), side: 1, winner: 0, bookNodes: 0 };
let ready = false, crashed = false, busy = false, thinking = false, revision = 0;
let bookEnabled = stored('book') !== '0', bookAvailable = true;
ui.numbers.checked = stored('numbers') !== '0';
if ([...ui.time.options].some(option => option.value === stored('time'))) ui.time.value = stored('time');
let opening = [];
try { opening = decodeMoves(stored('moves') ?? ''); } catch { /* corrupt record: start fresh */ }
let human = ['0', '1', '2'].includes(savedAi) ? humanOfAi(Number(savedAi)) : 2, best = null, cursor = 112, keyboardFocus = false;
let hover = -1, winLine = [];
let logs = [], logRenderQueued = false;
const config = () => ({ timeMs: Number(ui.time.value), maxDepth: 12, rootDepth: 16, leafDepth: 4 });
const humanTurn = () => human === 0 || state.side === human;
const needsReply = () => human !== 0 && !state.winner && state.side !== human;
function undoCount() {
  if (human === 0) return Math.min(1, state.moves.length);
  // Rewind through the latest human move, including any subsequent AI reply.
  for (let i = state.moves.length - 1; i >= 0; i--) {
    if (i % 2 + 1 === human) return state.moves.length - i;
  }
  return 0; // The AI's opening alone is not a human move to take back.
}
const notice = createToast(ui.notice, ui['notice-message'], ui['notice-close'], ui['notice-announcement']);
function renderLog() {
  if (logRenderQueued) return;
  logRenderQueued = true;
  setTimeout(() => {
    logRenderQueued = false;
    logs = logs.slice(-200);
    const text = logs.join('\n');
    ui.log.textContent = text;
    logPanel.scrollTop = logPanel.scrollHeight;
    // Only an active search may update the ring; late batches must not
    // overwrite a completed hint or resurrect a cancelled search's best point.
    if (!thinking) return;
    const match = [...text.matchAll(/mm:depth \d+ best\[([A-O])(\d+)\]/g)].at(-1);
    if (!match) return;
    const pos = (match[1].charCodeAt(0) - 65) * 15 + 15 - Number(match[2]);
    if (pos !== best) { best = pos; draw(); }
  }, 0);
}
function addLog(line) {
  logs.push(line.trimEnd());
  renderLog();
}
const client = new EngineClient(addLog);

function render() {
  sidebar.toggleAttribute('data-updating', ready && busy && !thinking);
  const colour = state.side === 1 ? '黑棋' : '白棋';
  let status;
  if (!ready) status = crashed ? '引擎已停止 · 点击新局恢复对局' : '正在加载 WASM 引擎…';
  else if (busy) status = thinking ? 'AI 正在推演…' : '正在更新局面…';
  else if (state.winner) status = ['', '黑棋胜利', '白棋胜利', '盘满，平局'][state.winner];
  else if (human === 0) status = `双人对弈 · 轮到${colour}`;
  else status = needsReply() ? `轮到 AI · ${colour} · 点击“AI 落子”` : `轮到你 · ${colour}`;
  setText(ui.status, status);
  setText(ui['engine-badge'], !ready ? (crashed ? '引擎已停止' : '引擎加载中')
    : `WASM 就绪 · ${!bookEnabled ? '纯搜索 · 开局库已关闭' : state.bookNodes ? '开局库已加载' : '纯搜索'}`);
  setText(ui['move-count'], `第 ${state.moves.length} 手`);
  ui['turn-stone'].className = `stone ${state.side === 1 ? 'black' : 'white'}`;
  for (const id of CONTROLS) ui[id].disabled = !ready || busy;
  ui.book.checked = bookEnabled;
  ui.book.disabled ||= !bookAvailable;
  ui.undo.disabled = !ready || undoCount() === 0 || (busy && !thinking);
  ui.hint.disabled ||= !!state.winner;
  ui['ai-move'].disabled ||= !!state.winner;
  ui['new-game'].disabled = busy;
  ui.stop.disabled = !thinking;
  for (const input of sideInputs) {
    // "None" can cancel a search; normal side changes wait until it finishes.
    input.disabled = !ready || (busy && !(thinking && input.value === '0'));
    input.checked = Number(input.value) === aiSide();
  }
  const aria = `15乘15五子棋棋盘，${state.moves.length}手。${status}。方向键移动，回车落子。`;
  if (canvas.getAttribute('aria-label') !== aria) canvas.setAttribute('aria-label', aria);
  draw();
}

// ---- board rendering (migrated from web_old/main.js) ----
const N = 15;
const STARS = [[3, 3], [3, 11], [11, 3], [11, 11], [7, 7]];
// The wood, grid and stones only change with the position or size; hover, the
// best-point ring, the win line and the keyboard cursor are cheap overlays.
const boardCache = document.createElement('canvas'), boardCtx = boardCache.getContext('2d');
let boardDirty = true;
// Gradients depend only on the buffer size, so they are rebuilt per size only.
let gradientSize = 0;
const gradients = new Map();
const gradient = (key, build) => {
  let g = gradients.get(key);
  if (!g) gradients.set(key, g = build());
  return g;
};

/** Buffer the canvas at clientWidth × dpr; return the cell size in buffer px (0 if not laid out). */
function fit() {
  const css = canvas.clientWidth || 0;
  if (css <= 0) return 0;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const px = Math.round(css * dpr);
  if (canvas.width !== px || canvas.height !== px) canvas.width = canvas.height = px;
  return px / (N + 1);
}

/** Stone gradient centred on the origin; drawStone translates it into place. */
function stoneGradient(color, r) {
  return gradient(`stone:${color}:${r}`, () => {
    const g = ctx.createRadialGradient(-r * 0.35, -r * 0.35, r * 0.1, 0, 0, r);
    if (color === 1) { g.addColorStop(0, '#6a6a6a'); g.addColorStop(1, '#0a0a0a'); }
    else { g.addColorStop(0, '#ffffff'); g.addColorStop(1, '#cfcfcf'); }
    return g;
  });
}

function drawStone(g, px, py, r, color, text, mark) {
  g.save();
  g.translate(px, py);
  g.shadowColor = 'rgba(0, 0, 0, 0.35)';
  g.shadowBlur = r * 0.5;
  g.shadowOffsetX = r * 0.12;
  g.shadowOffsetY = r * 0.18;
  g.fillStyle = stoneGradient(color, r);
  g.beginPath();
  g.arc(0, 0, r, 0, Math.PI * 2);
  g.fill();
  g.restore();
  // Path points are recorded in canvas space, so the arc survives restore().
  if (color === 2) { g.strokeStyle = 'rgba(0, 0, 0, 0.35)'; g.lineWidth = Math.max(1, r * 0.06); g.stroke(); }
  if (text !== null) {
    g.fillStyle = color === 1 ? '#eeeeee' : '#222222';
    g.font = `bold ${r * 1.05}px system-ui, -apple-system, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, px, py);
  }
  if (mark) {   // last move: small red dot near the top edge of the stone
    g.fillStyle = '#e53935';
    g.beginPath();
    g.arc(px, py - r * 0.68, r * 0.18, 0, Math.PI * 2);
    g.fill();
  }
}

/** Static layer: wooden board, grid, coordinates and the stones of the position. */
function paintBoard(c) {
  const g = boardCtx, px = boardCache.width, r = c * 0.44;
  const at = (x, y) => [(x + 1) * c, (y + 1) * c];
  if (gradientSize !== px) { gradients.clear(); gradientSize = px; }

  // wooden board
  g.fillStyle = gradient('wood', () => {
    const wood = g.createLinearGradient(0, 0, px, px);
    wood.addColorStop(0, '#e8bd72');
    wood.addColorStop(1, '#d7a24f');
    return wood;
  });
  g.fillRect(0, 0, px, px);

  // grid
  g.strokeStyle = '#5b3a12';
  g.lineWidth = Math.max(1, c * 0.03);
  g.beginPath();
  for (let i = 0; i < N; i++) {
    const p = (i + 1) * c;
    g.moveTo(c, p); g.lineTo(px - c, p);
    g.moveTo(p, c); g.lineTo(p, px - c);
  }
  g.stroke();
  g.lineWidth = Math.max(2, c * 0.06);
  g.strokeRect(c, c, px - 2 * c, px - 2 * c);

  // star points and coordinates
  g.fillStyle = '#3a2508';
  for (const [x, y] of STARS) {
    const [sx, sy] = at(x, y);
    g.beginPath(); g.arc(sx, sy, c * 0.09, 0, Math.PI * 2); g.fill();
  }
  g.fillStyle = '#4a2f0c';
  g.font = `${c * 0.32}px system-ui, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (let i = 0; i < N; i++) {
    g.fillText(String.fromCharCode(65 + i), (i + 1) * c, px - c / 2);
    g.fillText(String(N - i), c / 2, (i + 1) * c);
  }

  // stones
  const last = state.moves.length - 1, numbered = ui.numbers.checked;
  for (let i = 0; i <= last; i++) {
    const pos = state.moves[i];
    const [sx, sy] = at(Math.floor(pos / N), pos % N);
    drawStone(g, sx, sy, r, (i % 2) + 1, numbered ? String(i + 1) : null, i === last);
  }
}

function draw() {
  const c = fit();
  if (!c) return;
  const px = canvas.width, r = c * 0.44;
  const at = (x, y) => [(x + 1) * c, (y + 1) * c];
  if (boardDirty || boardCache.width !== px) {
    boardCache.width = boardCache.height = px; // Also clears the previous layer.
    paintBoard(c);
    boardDirty = false;
  }
  ctx.drawImage(boardCache, 0, 0);

  // Human hover preview, or either colour in the no-AI mode.
  if (hover >= 0 && !busy && !state.winner && humanTurn()) {
    const [hx, hy] = at(Math.floor(hover / N), hover % N);
    ctx.globalAlpha = 0.45;
    drawStone(ctx, hx, hy, r, state.side, null, false);
    ctx.globalAlpha = 1;
  }

  // winning five, engine's favourite / hint, keyboard cursor
  ctx.lineWidth = c * 0.08;
  ctx.strokeStyle = '#ffd600';
  for (const [x, y] of winLine) { const [sx, sy] = at(x, y); ctx.beginPath(); ctx.arc(sx, sy, r * 1.0, 0, Math.PI * 2); ctx.stroke(); }
  if (best !== null && !state.cells[best]) {
    const [bx, by] = at(Math.floor(best / N), best % N);
    ctx.strokeStyle = busy ? 'rgba(0, 160, 0, 0.75)' : '#00a000';
    ctx.beginPath(); ctx.arc(bx, by, r + c * 0.08, 0, Math.PI * 2); ctx.stroke();
  }
  if (keyboardFocus && !busy && !state.winner) {
    const [cx, cy] = at(Math.floor(cursor / N), cursor % N);
    ctx.strokeStyle = '#1f6fb2';
    ctx.lineWidth = c * 0.05;
    ctx.strokeRect(cx - r, cy - r, 2 * r, 2 * r);
  }
}

/** pos of the pointer event on the canvas, or -1 when outside the grid. */
function cellFromEvent(e) {
  const rect = canvas.getBoundingClientRect();
  const x = Math.round((e.clientX - rect.left) / rect.width * (N + 1)) - 1;
  const y = Math.round((e.clientY - rect.top) / rect.height * (N + 1)) - 1;
  return x >= 0 && x < N && y >= 0 && y < N ? x * N + y : -1;
}

/** Winning line through the last move (x, y) of colour, or null. */
function winLineAt(x, y, color) {
  for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
    const line = [[x, y]];
    for (const sign of [1, -1]) {
      let nx = x + dx * sign, ny = y + dy * sign;
      while (nx >= 0 && nx < N && ny >= 0 && ny < N && state.cells[nx * N + ny] === color) {
        line.push([nx, ny]);
        nx += dx * sign; ny += dy * sign;
      }
    }
    if (line.length >= 5) return line;
  }
  return null;
}

function commit(result) {
  state = result.state;
  boardDirty = true;
  const lastPos = state.moves.at(-1);
  winLine = lastPos !== undefined && (state.winner === 1 || state.winner === 2)
    ? winLineAt(Math.floor(lastPos / N), lastPos % N, state.winner) || []
    : [];
  ui.position.value = encodeMoves(state.moves);
  save('moves', ui.position.value);
  if (result.warning) notice(result.warning);
}

async function action(fn, autoplay = false, rollback = null) {
  if (!ready || busy) return;
  const token = ++revision;
  busy = true; render();
  let success = false;
  try {
    const result = await fn();
    if (token === revision) { commit(result); ui.source.textContent = '等待落子'; success = true; }
  } catch (error) {
    if (token === revision && !(error instanceof CancelledError)) {
      // Without a Worker nothing will answer later requests: say so instead of
      // pretending the engine is still loading.
      if (!client.worker) { ready = false; crashed = true; }
      rollback?.();
      notice(`${error.message}${crashed ? '。引擎已停止，点击“新局”恢复对局' : ''}`, { persistent: true });
    }
  }
  finally {
    if (token === revision) {
      busy = false; render();
      if (success && autoplay && needsReply()) void aiMove(false);
    }
  }
}

async function aiMove(hint) {
  if (!ready || busy || state.winner) return;
  const token = ++revision;
  busy = thinking = true; best = null;
  logs = [hint ? '正在寻找提示…' : '正在搜索最佳着…'];
  ui.source.textContent = '推演中';
  renderLog();
  render();
  let success = false;
  try {
    const result = await client.request('think', { config: config(), play: !hint });
    if (token !== revision) return;
    commit(result);
    best = hint ? result.pos : null;
    ui.source.textContent = SOURCE[result.source] ?? '搜索';
    addLog(`${hint ? '提示' : 'AI'} ${label(result.pos)} [${SOURCE[result.source]}]`);
    success = true;
  } catch (error) {
    if (token === revision && !(error instanceof CancelledError)) {
      if (!client.worker) { ready = false; crashed = true; }
      notice(`${error.message}${crashed ? '。引擎已停止，点击“新局”恢复对局' : ''}`, { persistent: true });
    }
  } finally {
    if (token === revision) {
      busy = thinking = false; render();
      // A manual AI move may stand in for the human. Still answer the
      // opponent's turn, otherwise the board remains locked on the AI side.
      if (success && !hint && needsReply()) void aiMove(false);
    }
  }
}

async function restart(moves, autoplay = false) {
  const token = ++revision;
  ready = false; crashed = false; busy = true; thinking = false; best = null; render();
  let success = false;
  try {
    const result = await client.start(moves, config(), { bookEnabled });
    if (token !== revision) return;
    commit(result); ready = true; success = true;
    bookAvailable = result.bookAvailable ?? true;
    ui.source.textContent = '等待落子';
    addLog(`引擎就绪 · ${!bookAvailable ? '纯搜索模式（开局库不可用）' : !bookEnabled ? '纯搜索模式（开局库已关闭）' : `开局库 ${state.bookNodes} 节点`}`);
  } catch (error) {
    if (token === revision && !(error instanceof CancelledError)) notice(`加载失败：${error.message}。请重新构建或点击新局重试。`, { persistent: true });
  } finally {
    if (token === revision) {
      busy = false; render();
      if (success && autoplay && needsReply()) void aiMove(false);
    }
  }
}

function play(pos) {
  if (!ready || busy || state.winner || !humanTurn()) return;
  if (state.cells[pos]) { notice('该点已有棋子'); return; }
  best = null;
  void action(() => client.request('play', { pos }), true);
}

canvas.addEventListener('click', event => {
  keyboardFocus = false;
  const pos = cellFromEvent(event);
  if (pos < 0) return;
  cursor = pos;
  play(pos);
});
canvas.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      event.ctrlKey || event.altKey || event.metaKey) return;
  const key = event.key.toLowerCase();
  const command = { n: 'new-game', z: 'undo', h: 'hint' }[key];
  if (command || key === 'x') {
    event.preventDefault();
    if (event.repeat) return;
    if (command) ui[command].click();
    else switchSide();
    return;
  }
  let x = Math.floor(cursor / N), y = cursor % N;
  if (event.key === 'ArrowLeft') x--;
  else if (event.key === 'ArrowRight') x++;
  else if (event.key === 'ArrowUp') y--;
  else if (event.key === 'ArrowDown') y++;
  else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); play(cursor); return; }
  else return;
  event.preventDefault(); keyboardFocus = true;
  const edge = N - 1;
  cursor = Math.min(edge, Math.max(0, x)) * N + Math.min(edge, Math.max(0, y)); draw();
});
canvas.addEventListener('blur', () => { keyboardFocus = false; draw(); });
canvas.addEventListener('pointermove', event => {
  if (event.pointerType !== 'mouse') return;
  const pos = busy || state.winner || !humanTurn() ? -1 : cellFromEvent(event);
  if (pos !== hover) { hover = pos; draw(); }
});
canvas.addEventListener('pointerleave', () => {
  if (hover !== -1) { hover = -1; draw(); }
});
new ResizeObserver(draw).observe(canvas);
ui.numbers.addEventListener('change', () => { boardDirty = true; save('numbers', ui.numbers.checked ? '1' : '0'); draw(); });
ui.time.addEventListener('change', () => save('time', ui.time.value));

ui['new-game'].addEventListener('click', () => {
  logs = ['新局开始']; renderLog(); ui.source.textContent = '等待落子';
  // After a crash the same position is rebuilt instead of an empty board.
  if (!ready) { void restart(crashed ? state.moves : [], true); return; }
  best = null;
  void action(() => client.request('newGame'), true);
});
ui.undo.addEventListener('click', () => {
  if (!ready || (busy && !thinking)) return;
  const count = undoCount();
  if (!count) return;
  best = null; hover = -1;
  if (thinking) { void restart(state.moves.slice(0, -count)); return; }
  void action(() => client.request('undo', { count }));
});
ui.book.addEventListener('change', () => {
  // Committed only on success; render() re-syncs the checkbox if the engine kept its book.
  const enabled = ui.book.checked;
  void action(async () => {
    const result = await client.request('book', { enabled });
    bookEnabled = enabled; save('book', enabled ? '1' : '0');
    return result;
  });
});
ui.hint.addEventListener('click', () => { void aiMove(true); });
ui['ai-move'].addEventListener('click', () => { void aiMove(false); });
ui.stop.addEventListener('click', () => {
  if (!thinking) return;
  notice('已停止思考，保留当前局面。可点击 AI 落子继续。');
  addLog('用户停止：终止 Worker，按当前棋谱恢复引擎。');
  void restart([...state.moves]);
});
function setHuman(side) {
  if (!ready || (busy && !(thinking && side === 0))) { render(); return; }
  human = side; best = null; hover = -1; save('ai', aiSide());
  if (thinking) { void restart([...state.moves]); return; }
  render();
  if (needsReply()) void aiMove(false);
}
function switchSide() { setHuman(human === 1 ? 2 : 1); }
sideInputs.forEach(input => input.addEventListener('change', () => {
  setHuman(humanOfAi(Number(input.value)));
}));
ui.import.addEventListener('click', () => {
  try {
    const moves = decodeMoves(ui.position.value);
    best = null;
    void action(() => client.request('restore', { moves }));
  } catch (error) { notice(error.message, { persistent: true }); }
});
ui.export.addEventListener('click', async () => {
  const text = encodeMoves(state.moves);
  if (!text) { notice('当前为空局面'); return; }
  try {
    await navigator.clipboard.writeText(text); notice('棋谱已复制');
  } catch {
    // The textarea normally mirrors the position; select it for manual copying.
    ui.position.value = text; ui.position.focus(); ui.position.select(); notice('请手动复制已选中的棋谱');
  }
});
window.addEventListener('pagehide', () => { revision++; client.terminate(); });
window.addEventListener('pageshow', event => { if (event.persisted) void restart([...state.moves]); });
// Restored game: the AI opens if it is its turn (e.g. AI 执黑 on an empty board).
void restart(opening, true);
