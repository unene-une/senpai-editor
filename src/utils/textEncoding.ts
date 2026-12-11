import Encoding from 'encoding-japanese';

/** 保存時に扱う文字コード。それ以外の値は UTF-8 として扱う */
export type SaveEncoding = 'UTF-8' | 'Shift-JIS';

export type EncodeResult =
  | { ok: true; bytes: Uint8Array }
  /** chars は表せない文字（重複なし・出現順、最大 maxChars 個）、total はその種類数 */
  | { ok: false; chars: string[]; total: number };

const toSjis = (text: string): number[] =>
  // fallback: 'error' を付けると、表せない文字で '?' に置き換えずに例外を投げる
  // （encoding-japanese 2.2.0 の UTF8ToSJIS → handleFallback で確認）
  Encoding.convert(Encoding.stringToCode(text), {
    to: 'SJIS',
    from: 'UNICODE',
    fallback: 'error',
  });

/**
 * 本文を保存用のバイト列に変換する。ディスクには触らない。
 * Shift-JIS で表せない文字があるときは変換せずに、その文字を返す。
 */
export function encodeForSave(text: string, encoding: SaveEncoding, maxChars = 20): EncodeResult {
  if (encoding !== 'Shift-JIS') {
    return { ok: true, bytes: new TextEncoder().encode(text) };
  }
  try {
    return { ok: true, bytes: new Uint8Array(toSjis(text)) };
  } catch {
    // 例外のメッセージは UTF-8 のバイト列なので、どの文字かは 1 文字ずつ調べ直す
    // （for...of なのでサロゲートペアの 𠮷 や絵文字も 1 文字として扱える）
    const seen = new Set<string>();
    const chars: string[] = [];
    let total = 0;
    for (const ch of text) {
      if (seen.has(ch)) continue;
      seen.add(ch);
      try {
        toSjis(ch);
      } catch {
        total++;
        if (chars.length < maxChars) chars.push(ch);
      }
    }
    return { ok: false, chars, total };
  }
}
