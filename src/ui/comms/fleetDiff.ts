// Preview rows can be truncated. Never infer offsets before a real hunk header.
export function diffRows(lines: string[]) {
  let left = 0
  let right = 0
  let hunk = false
  return lines.map(text => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)
    if (header) {
      left = Number(header[1])
      right = Number(header[2])
      hunk = true
    }
    const sign = text[0]
    return {
      text,
      sign: hunk ? sign : undefined,
      oldLine: hunk && (sign === '-' || sign === ' ') ? left++ : undefined,
      newLine: hunk && (sign === '+' || sign === ' ') ? right++ : undefined,
    }
  })
}
