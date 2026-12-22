const REQUEST_TIMEOUT_MS = 20_000;

/**
 * X への 1 要求に付ける時間切れ。呼び出し側の停止指示があれば合成する。
 * 応答が返らないままだと受信ループが終わらず、認証情報の載せ替えも停止処理も待ち続ける。
 * 時間切れだけにしないのは、要求を何回か続ける呼び出しが、停止指示の後もその総和ぶん待つため。
 */
export function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}
