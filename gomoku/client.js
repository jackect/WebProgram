export class CancelledError extends Error {
  constructor() { super('思考已停止'); this.name = 'CancelledError'; }
}

// Worker termination is deliberate: synchronous WASM cannot service an
// ordinary postMessage(STOP). Rebuild from the last committed native snapshot.
export class EngineClient {
  constructor(onLog) {
    this.onLog = onLog;
    this.pending = new Map();
    this.nextId = 1;
    this.worker = null;
    this.book = undefined; // undefined: not fetched yet; Uint8Array once loaded
    this.bookError = null;
  }

  // Download the opening book once per page. Every rebuilt Worker receives a
  // copy in its init message instead of fetching it again.
  async fetchBook() {
    if (this.book !== undefined) return this.book;
    try {
      const response = await fetch(new URL('./book.bin', import.meta.url));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      this.book = new Uint8Array(await response.arrayBuffer());
      this.bookError = null;
    } catch (error) {
      this.bookError = error.message; // Leave this.book undefined so a restart may retry.
    }
    return this.book ?? null;
  }

  async start(moves = [], config = {}, { bookEnabled = true } = {}) {
    this.terminate();
    const book = await this.fetchBook();
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker = worker;
    worker.onmessage = ({ data }) => {
      if (this.worker !== worker) return;
      const task = this.pending.get(data.id);
      if (!task) {
        // Engine output outside any request (e.g. after a cancellation) is
        // still shown, but marked so it cannot be mistaken for search output.
        if (data.type === 'log') this.onLog(`[无请求] ${data.line}`);
        return;
      }
      if (data.type === 'log') { this.onLog(data.line); return; }
      this.pending.delete(data.id);
      if (data.type === 'error') {
        const error = new Error(data.error.message);
        error.code = data.error.code;
        task.reject(error);
      } else task.resolve(data.result);
    };
    worker.onerror = event => {
      if (this.worker !== worker) return;
      this.terminate(new Error(event.message || 'WASM Worker 加载失败'));
    };
    worker.onmessageerror = () => {
      if (this.worker === worker) this.terminate(new Error('Worker 消息解码失败'));
    };
    return this.request('init', { moves, config, book, bookError: this.bookError, bookEnabled });
  }

  request(command, data = {}) {
    if (!this.worker) return Promise.reject(new Error('引擎未运行，请点击新局重试'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.worker.postMessage({ id, command, data }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  terminate(reason = new CancelledError()) {
    this.worker?.terminate();
    this.worker = null;
    for (const task of this.pending.values()) task.reject(reason);
    this.pending.clear();
  }
}
