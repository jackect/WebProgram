// A single non-modal notification, outside the workspace's layout flow.
// Native Popover is enhanced with a fixed-position fallback for older browsers.
export function createToast(toast, message, close, announcer) {
  const native = Object.hasOwn(HTMLElement.prototype, 'popover');
  let timer, previousFocus = null;
  let persistent = false, hovered = false;
  const pause = () => clearTimeout(timer);
  const focused = () => toast.contains(document.activeElement);
  function finishClose(restoreFocus = focused()) {
    pause();
    if (restoreFocus && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    toast.hidden = true;
  }
  function hide() {
    // Native hidePopover may move focus itself, so capture it before closing.
    const restoreFocus = focused();
    if (native && toast.matches(':popover-open')) toast.hidePopover();
    finishClose(restoreFocus);
  }
  function schedule() {
    pause();
    if (!persistent && !hovered && !focused() && !toast.hidden) {
      timer = setTimeout(hide, 5000);
    }
  }
  close.addEventListener('click', hide);
  toast.addEventListener('toggle', event => { if (event.newState === 'closed') finishClose(); });
  toast.addEventListener('pointerenter', () => { hovered = true; pause(); });
  toast.addEventListener('pointerleave', () => { hovered = false; schedule(); });
  toast.addEventListener('focusin', pause);
  toast.addEventListener('focusout', () => setTimeout(schedule, 0));
  return (text, options = {}) => {
    // Routine actions must not clear or reopen a notification on every move.
    if (!text) return;
    pause();
    persistent = !!options.persistent;
    if (!focused()) previousFocus = document.activeElement;
    message.textContent = text;
    toast.hidden = false;
    if (native && !toast.matches(':popover-open')) toast.showPopover();
    if (typeof document.ariaNotify === 'function') document.ariaNotify(text, { priority: 'normal' });
    else announcer.textContent = text;
    schedule();
  };
}
