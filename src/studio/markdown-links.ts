/** 两端只识别单行行内链接；支持尖括号包裹的路径以及 URL 中的一层括号。 */
export const markdownLink = /\[([^\[\]\n]+)\]\([ \t]*(?:<([^<>\n]+)>|((?:[^()\s]|\([^()\n]*\))+))[ \t]*\)/
export const localDestination = (target: string) => /^(?:\/|file:|[a-z]:[\\/]|\\\\)/i.test(target)

/** 围栏的结束标记须与开头同字符且不少于开头长度；代码内的短围栏属于正文。 */
export const fenceStart = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/
export function fenceEnd(line: string, marker: string): boolean {
  const end = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1]
  return !!end && end[0] === marker[0] && end.length >= marker.length
}
