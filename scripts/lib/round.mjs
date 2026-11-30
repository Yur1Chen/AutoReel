/**
 * 与 PowerShell `[math]::Round` 相同的取整语义：.5 进偶数（banker's rounding），
 * 不是 JS 的 Math.round（.5 一律进位）。历史成片的 kills.json 就是按这套语义出的数。
 *
 * 真要命的是 ROI 换算：1080p 下 `230 * 0.75 = 172.5`，银行家舍入得 172、Math.round 得 173，
 * 槽位差 1px 会让 OCR 输入跟着变，判定与成片也就不再可复现。
 *
 * @param {number} value
 * @param {number} [digits]
 */
export function psRound (value, digits = 0) {
  if (!Number.isFinite(value)) return value
  const f = 10 ** digits
  const x = value * f
  const floor = Math.floor(x)
  const diff = x - floor
  let n
  if (diff > 0.5) n = floor + 1
  else if (diff < 0.5) n = floor
  else n = floor % 2 === 0 ? floor : floor + 1
  return n / f
}
