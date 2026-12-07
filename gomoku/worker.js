import { Engine } from './engine.js';

let engine, currentId;
let bookBytes = null; // Opening book received at init; kept for later toggling.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  // A rejected chain would silently swallow every later message, so keep the
  // queue alive and let handle() report the failure for the offending one.
  queue = queue.then(() => handle(data)).catch(error => console.error('引擎消息处理失败', error));
};
async function handle(message) {
  let id, command, data = {};
  try {
    ({ id, command, data = {} } = message);
    currentId = id;
    let result;
    if (command === 'init') {
      engine?.destroy();
      engine = await Engine.create(line => self.postMessage({ type: 'log', id: currentId, line }));
      let warning = null;
      // The main thread downloads the book once and sends a copy here.
      bookBytes = data.book instanceof Uint8Array ? data.book : null;
      if (data.bookEnabled ?? true) {
        try {
          if (!bookBytes) throw new Error(data.bookError ?? '主线程未提供开局库');
          engine.loadBook(bookBytes);
        } catch (error) { warning = `开局库不可用，已切换为纯搜索：${error.message}`; }
      }
      engine.configure(data.config);
      engine.restore(data.moves ?? []);
      result = { state: engine.state(), warning, bookAvailable: bookBytes !== null };
    } else {
      if (!engine) throw new Error('引擎尚未初始化');
      switch (command) {
        case 'play': engine.play(data.pos); break;
        case 'newGame': engine.newGame(); break;
        case 'undo':
          for (let i = 0; i < data.count; i++) engine.undo();
          break;
        case 'restore': engine.restore(data.moves); break;
        case 'book':
          if (data.enabled && !bookBytes) throw new Error('开局库不可用，无法启用');
          engine.loadBook(data.enabled ? bookBytes : null);
          self.postMessage({ type: 'log', id, line: `开局库已${data.enabled ? '启用' : '关闭'}` });
          break;
        case 'think': {
          engine.configure(data.config);
          const move = engine.think();
          if (data.play) engine.play(move.pos);
          result = { ...move, state: engine.state() };
          break;
        }
        default: throw new Error(`未知 Web 指令：${command}`);
      }
      result ??= { state: engine.state() };
    }
    self.postMessage({ type: 'result', id, result });
  } catch (error) {
    self.postMessage({ type: 'error', id, error: { message: error.message, code: error.code } });
  }
}
