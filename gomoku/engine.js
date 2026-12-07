import createGomoku from './gomoku.js';

export const CMD = Object.freeze({ NEW_GAME: 1, PLAY: 2, UNDO: 3, STOP: 4,
  THINK: 5, CONFIG: 6, STATE: 7, LOG: 8, BOOK: 9 });
export const SOURCE = ['开局库', '开局规则', '战术', '搜索', 'VCF'];
export const ERRORS = { '-1': '参数越界', '-2': '该点已有棋子', '-3': '对局已结束',
  '-4': '没有合法着法', '-5': '参数非法', '-6': '引擎忙', '-7': '没有棋可撤',
  '-8': '未知指令', '-9': '开局库格式错误', '-10': '内存不足' };
const MAX_BOOK_BYTES = 1 << 24;

export class EngineError extends Error {
  constructor(code) { super(ERRORS[code] ?? `引擎错误 ${code}`); this.code = code; }
}

// wasm32 ABI: int/pointer/size_t are all 4 bytes. No extra C API is needed.
export class Engine {
  static async create(onLog = () => {}) {
    const module = await createGomoku();
    return new Engine(module, onLog);
  }

  constructor(module, onLog) {
    this.module = module;
    this.handle = module._gmk_create();
    if (!this.handle) throw new EngineError(-10);
    this.callback = null;
    const decoder = new TextDecoder();
    try {
      this.callback = module.addFunction((ptr, length) => {
        // Do not retain a view of growing WASM memory or unwind JS into C.
        try { onLog(decoder.decode(module.HEAPU8.subarray(ptr, ptr + length))); }
        catch (error) { console.error('日志回调失败', error); }
      }, 'vii');
      this.buffer(4, ptr => {
        this.write(ptr, [this.callback]);
        this.dispatch(CMD.LOG, ptr);
      });
    } catch (error) {
      module._gmk_destroy(this.handle);
      this.handle = 0;
      if (this.callback !== null) module.removeFunction(this.callback);
      throw error;
    }
  }

  dispatch(command, ptr = 0) {
    if (!this.handle) throw new EngineError(-5);
    const rc = this.module._gmk_dispatch(this.handle, command, ptr);
    if (rc < 0) throw new EngineError(rc);
  }

  buffer(size, fn) {
    const ptr = this.module._malloc(size);
    if (!ptr) throw new EngineError(-10);
    try { return fn(ptr); } finally { this.module._free(ptr); }
  }

  write(ptr, ints) { this.module.HEAP32.set(ints, ptr >>> 2); }

  loadBook(bytes) {
    if (bytes !== null && !(bytes instanceof Uint8Array)) throw new TypeError('书必须为 Uint8Array 或 null');
    if (bytes !== null && !bytes.length) throw new EngineError(-9);
    if (bytes !== null && bytes.length > MAX_BOOK_BYTES) throw new EngineError(-1);
    this.buffer(8, payload => {
      if (bytes === null) {
        this.write(payload, [0, 0]);
        this.dispatch(CMD.BOOK, payload);
      } else {
        this.buffer(bytes.length, ptr => {
          this.module.HEAPU8.set(bytes, ptr);
          this.write(payload, [ptr, bytes.length]);
          this.dispatch(CMD.BOOK, payload);
        });
      }
    });
  }

  configure({ timeMs = 2000, maxDepth = 12, rootDepth = 16, leafDepth = 4 } = {}) {
    const values = [timeMs, maxDepth, rootDepth, leafDepth];
    if (values.some(n => !Number.isInteger(n) || n < -2147483648 || n > 2147483647)) {
      throw new EngineError(-1);
    }
    this.buffer(16, ptr => { this.write(ptr, values); this.dispatch(CMD.CONFIG, ptr); });
  }

  play(pos) {
    if (!Number.isInteger(pos) || pos < 0 || pos >= 225) throw new EngineError(-1);
    this.buffer(4, ptr => { this.write(ptr, [pos]); this.dispatch(CMD.PLAY, ptr); });
  }

  newGame() { this.dispatch(CMD.NEW_GAME); }
  undo() { this.dispatch(CMD.UNDO); }

  think() {
    return this.buffer(16, ptr => {
      this.write(ptr, [0, 0, 0, 0]);
      this.dispatch(CMD.THINK, ptr);
      const heap = this.module.HEAP32;
      return { pos: heap[(ptr >>> 2) + 2], source: heap[(ptr >>> 2) + 3] };
    });
  }

  state() {
    return this.buffer(1832, ptr => {
      this.dispatch(CMD.STATE, ptr);
      const data = Array.from(this.module.HEAP32.subarray(ptr >>> 2, (ptr >>> 2) + 458));
      return { cells: data.slice(0, 225), moves: data.slice(225, 225 + data[450]),
        moveCount: data[450], side: data[451], winner: data[452], bookNodes: data[453],
        config: { timeMs: data[454], maxDepth: data[455], rootDepth: data[456], leafDepth: data[457] } };
    });
  }

  // Validate on a temporary board in JS first so malformed imports leave state intact.
  restore(moves) {
    validateMoves(moves);
    this.newGame();
    for (const pos of moves) this.play(pos);
  }

  destroy() {
    if (!this.handle) return;
    const rc = this.module._gmk_destroy(this.handle);
    if (rc < 0) throw new EngineError(rc);
    this.handle = 0;
    this.module.removeFunction(this.callback);
    this.callback = null;
  }
}

export function label(pos) { return `${String.fromCharCode(65 + Math.floor(pos / 15))}${15 - pos % 15}`; }
export function encodeMoves(moves) { return moves.map(pos => label(pos).toLowerCase()).join(' '); }

export function decodeMoves(text) {
  const moves = [];
  let remaining = text.trim();
  while (remaining.length) {
    remaining = remaining.replace(/^[\s,]+/, '');
    if (!remaining) break;
    const match = /^([a-o])(\d+)/i.exec(remaining);
    if (!match || +match[2] < 1 || +match[2] > 15) throw new Error(`无效棋谱：${remaining.slice(0, 12)}`);
    moves.push((match[1].toLowerCase().charCodeAt(0) - 97) * 15 + 15 - +match[2]);
    remaining = remaining.slice(match[0].length);
  }
  validateMoves(moves);
  return moves;
}

export function validateMoves(moves) {
  if (!Array.isArray(moves) || moves.length > 225) throw new EngineError(-1);
  const cells = new Array(225).fill(0);
  let winner = 0;
  for (let i = 0; i < moves.length; i++) {
    const pos = moves[i];
    if (!Number.isInteger(pos) || pos < 0 || pos >= 225) throw new EngineError(-1);
    if (winner) throw new EngineError(-3);
    if (cells[pos]) throw new EngineError(-2);
    const colour = i % 2 + 1, x = Math.floor(pos / 15), y = pos % 15;
    cells[pos] = colour;
    for (const [dx, dy] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
      let length = 1;
      for (const sign of [-1, 1]) {
        let nx = x + dx * sign, ny = y + dy * sign;
        while (nx >= 0 && nx < 15 && ny >= 0 && ny < 15 && cells[nx * 15 + ny] === colour) {
          length++; nx += dx * sign; ny += dy * sign;
        }
      }
      if (length >= 5) winner = colour;
    }
  }
  return cells;
}
