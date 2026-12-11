import { writeFile, rename, remove } from '@tauri-apps/plugin-fs';

/**
 * 一時ファイルの拡張子。サイドバーは .txt しか表示しないので、ここに出ることはない。
 * capabilities/default.json の fs:allow-remove はこの拡張子に限って許可している。
 */
export const TEMP_FILE_EXTENSION = '.senpai-tmp';

/**
 * 同じフォルダの一時ファイルに書いてから rename で置き換える。
 * 書き込みや rename が失敗しても元のファイルはそのまま残り、一時ファイルは片付ける。
 * beforeReplace は rename の直前に呼ばれる（外部変更の検出を抑える markSaved 用）。
 */
export async function writeFileAtomic(
  path: string,
  bytes: Uint8Array,
  beforeReplace?: () => void,
): Promise<void> {
  // 「原稿.txt.<ランダム>.senpai-tmp」。先頭をドットにしないのは、Unix では
  // スコープの glob が先頭のドットに一致しない（require_literal_leading_dot）ため
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = `${path}.${suffix}${TEMP_FILE_EXTENSION}`;
  try {
    await writeFile(tmpPath, bytes);
    beforeReplace?.();
    await renameWithRetry(tmpPath, path);
  } catch (err) {
    try {
      await remove(tmpPath);
    } catch {
      // 一時ファイルを作る前に失敗した場合など。元のエラーを優先して投げる
    }
    throw err;
  }
}

// Windows では書いた直後のファイルをウイルス対策ソフトなどが一瞬開いていて、
// rename が失敗することがあるので、少し待って数回だけやり直す
async function renameWithRetry(from: string, to: string, attempts = 3): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      if (i >= attempts) throw err;
      await new Promise(resolve => setTimeout(resolve, 100 * i));
    }
  }
}

const pathLocks = new Map<string, Promise<unknown>>();

/**
 * 同じパスへの処理を 1 つずつ順番に実行する（自動保存と Ctrl+S が重なった場合など）。
 * Windows のパスは大文字小文字と区切り文字の違いを同一視する。
 */
export function runExclusiveForPath<T>(path: string, task: () => Promise<T>): Promise<T> {
  const key = path.replace(/\//g, '\\').toLowerCase();
  const prev = pathLocks.get(key) ?? Promise.resolve();
  // prev は失敗しない Promise（下の tail）なので、前の処理が失敗しても次は実行される
  const run = prev.then(task);
  const tail = run.then(() => undefined, () => undefined);
  pathLocks.set(key, tail);
  tail.then(() => {
    if (pathLocks.get(key) === tail) pathLocks.delete(key);
  });
  return run;
}
