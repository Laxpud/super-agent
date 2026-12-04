const label = /\[([^\[\]\r\n]+)\]/
const destination = /(?:<([^<>\r\n]+)>|((?:[^()\s\\]|\\[^\s]|\((?:[^()\\\r\n]|\\[^\r\n])*\))+))/
const title = /(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|\((?:[^()\\\r\n]|\\[^\r\n])*\))/

/** Web 与飞书共用的单行链接。三个捕获组依次是标签、尖括号目标、裸目标；可选标题不占用捕获组。 */
export const markdownLink = new RegExp(`${label.source}\\([ \\t]*${destination.source}(?:[ \\t]+${title.source})?[ \\t]*\\)`)
/** 引用定义的目标和标题可以另起一行；捕获组顺序与行内链接一致。 */
export const markdownDefinition = new RegExp(`^ {0,3}${label.source}:[ \\t]*(?:\\r?\\n[ \\t]*)?${destination.source}(?:(?:[ \\t]+|[ \\t]*\\r?\\n[ \\t]*)${title.source})?[ \\t]*(?=\\r?$)`, 'm')
export const markdownReference = new RegExp(`${label.source}(?:\\[([^\\[\\]\\r\\n]*)\\])?`)
export const localDestination = (target: string) => /^(?:\/|file:|[a-z]:[\\/]|\\\\)/i.test(target)

/** 反引号围栏的语言说明不能再含反引号，否则可能只是行首的行内代码。两种围栏都只由同型且不短于开头的标记关闭。 */
export const fenceStart = /^ {0,3}(?!`+[^`\n]+`)(`{3,}|~{3,})([^\n]*)$/
export function fenceEnd(line: string, marker: string): boolean {
  const end = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1]
  return !!end && end[0] === marker[0] && end.length >= marker.length
}
