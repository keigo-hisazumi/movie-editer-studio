/**
 * 席を外していた（画面オフ・画面のロック・スリープ・ウインドウが隠れていた）・音の出力の機器が変わった、を知らせる。
 *
 * Mac の WebView（WebKit）の AudioContext は、画面オフやスリープ、出力の機器の切り替え（モニターのスピーカー・
 * オーディオインターフェイスが消えて戻るなど）の後、state は running のまま時刻も進むのに、音がどこにも出なくなることがある。
 * そうなると「止まった」とは見分けられないので、戻ってきたときに AudioContext を作り直す（作り直せば音が出る）。
 *
 * 知らせるとき：
 * - ページが隠れて（visibilitychange）から minAwayMs 以上たって見えるようになった
 * - ほかのアプリ（Premiere など）に移って（ウインドウの blur）から minAwayMs 以上たって戻ってきた（focus）。
 *   ほかのアプリが音の出力を使う・サンプルレートを変えると、隠れていなくても音が出なくなることがある
 * - タイマーが GAP_MS 以上止まっていた（スリープから戻った）
 * - 音の出入りの機器が変わった（navigator.mediaDevices の devicechange。使えないときは知らせない）
 */

/** このくらいタイマーが止まっていたら、スリープしていたとみなす（ミリ秒） */
const GAP_MS = 5000;
const TICK_MS = 1000;
/** 機器が変わった知らせは続けて来ることがあるので、まとめる（ミリ秒） */
const DEVICE_SETTLE_MS = 800;

/** 続けて来た知らせ（隠れた＋フォーカスが外れたなど）を 1 回にまとめる（ミリ秒） */
const DEDUP_MS = 1000;

/** 戻ってきたら cb(わけ) を呼ぶ。返した関数で見張りをやめる */
export function watchAway(notify: (why: string) => void, minAwayMs = 3000): () => void {
  let firedAt = -Infinity;
  const cb = (why: string): void => {
    const now = performance.now();
    if (now - firedAt < DEDUP_MS) return;
    firedAt = now;
    notify(why);
  };
  let hiddenAt = document.visibilityState === 'hidden' ? performance.now() : -1;
  const onVis = (): void => {
    if (document.visibilityState === 'hidden') {
      if (hiddenAt < 0) hiddenAt = performance.now();
      return;
    }
    if (hiddenAt < 0) return;
    const away = performance.now() - hiddenAt;
    hiddenAt = -1;
    if (away >= minAwayMs) cb(`画面が隠れていた（${Math.round(away / 1000)} 秒）`);
  };
  document.addEventListener('visibilitychange', onVis);

  let blurredAt = typeof document.hasFocus === 'function' && !document.hasFocus() ? performance.now() : -1;
  const onBlur = (): void => {
    if (blurredAt < 0) blurredAt = performance.now();
  };
  const onFocus = (): void => {
    if (blurredAt < 0) return;
    const away = performance.now() - blurredAt;
    blurredAt = -1;
    if (away >= minAwayMs) cb(`ほかのアプリから戻った（${Math.round(away / 1000)} 秒）`);
  };
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);

  // スリープの間はタイマーが進まない（壁の時計は進む）
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const gap = now - last;
    last = now;
    if (gap >= GAP_MS) cb(`スリープから戻った（${Math.round(gap / 1000)} 秒止まっていた）`);
  }, TICK_MS);

  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  let settle: ReturnType<typeof setTimeout> | 0 = 0;
  const onDevice = (): void => {
    if (settle) clearTimeout(settle);
    settle = setTimeout(() => {
      settle = 0;
      cb('音の出力の機器が変わった');
    }, DEVICE_SETTLE_MS);
  };
  md?.addEventListener?.('devicechange', onDevice);

  return () => {
    document.removeEventListener('visibilitychange', onVis);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    clearInterval(timer);
    if (settle) clearTimeout(settle);
    md?.removeEventListener?.('devicechange', onDevice);
  };
}
