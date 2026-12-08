/**
 * ビューア（movie-editer-viewer）の style.css を、studio のホームの中（.vw）だけに効くように書き換える。
 * ビューアの CSS は :root・body・タグ名に直接書いてあるので、そのまま読むと編集画面・準備の画面まで変わってしまう。
 * - :root・html・body → .vw
 * - ほかのセレクタ → 頭に .vw を付ける（@media の中も）
 * - 暗い画面だけにする（studio はダークモードだけ）：@media (prefers-color-scheme:dark) の中身は Mac の設定によらず使う
 */
export function scopeCss(css: string, scope = '.vw'): string {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('{', i);
    if (open < 0) break;
    const prelude = src.slice(i, open).trim();
    if (prelude.startsWith('@')) {
      // @media などは中身を探して、中のルールにも同じことをする
      let depth = 1;
      let j = open + 1;
      while (j < src.length && depth > 0) {
        if (src[j] === '{') depth++;
        else if (src[j] === '}') depth--;
        j++;
      }
      const inner = scopeCss(src.slice(open + 1, j - 1), scope);
      if (/prefers-color-scheme\s*:\s*dark/.test(prelude)) out.push(inner);
      else if (!/prefers-color-scheme\s*:\s*light/.test(prelude)) out.push(`${prelude}{${inner}}`);
      i = j;
      continue;
    }
    const close = src.indexOf('}', open);
    const body = src.slice(open + 1, close < 0 ? src.length : close);
    out.push(`${scopeSelectors(prelude, scope)}{${body}}`);
    i = close < 0 ? src.length : close + 1;
  }
  return out.join('\n');
}

/** セレクタの並び（, 区切り）それぞれに scope を付ける */
export function scopeSelectors(selectors: string, scope: string): string {
  return selectors
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = /^(:root|html|body)(?![\w-])/.exec(s);
      return m ? scope + s.slice(m[0].length) : `${scope} ${s}`;
    })
    .join(',');
}
