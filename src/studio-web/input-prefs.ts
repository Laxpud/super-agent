/** 发送键属于当前浏览器，不参与宿主设置的修订与保存。 */
import { useSyncExternalStore } from 'react'

export type SendKeyMode = 'enter' | 'shift-enter'
const key = 'agent-studio.send-key-mode'
const listeners = new Set<() => void>()
let memoryOnly: SendKeyMode | undefined

function snapshot(): SendKeyMode {
  if (memoryOnly) return memoryOnly
  try { return window.localStorage.getItem(key) === 'shift-enter' ? 'shift-enter' : 'enter' }
  catch { return 'enter' }
}

function notify() { for (const listener of listeners) listener() }
function storageChanged(event: StorageEvent) {
  if (event.key === key || event.key === null) notify()
}
function subscribe(listener: () => void) {
  if (!listeners.size) window.addEventListener('storage', storageChanged)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) window.removeEventListener('storage', storageChanged)
  }
}

export function useSendKeyMode() { return useSyncExternalStore(subscribe, snapshot, (): SendKeyMode => 'enter') }
export function setSendKeyMode(mode: SendKeyMode) {
  // 写入受限时以本页内存为准；即使旧存储仍可读，也不能把刚选的快捷键改回去。
  try { window.localStorage.setItem(key, mode); memoryOnly = undefined }
  catch { memoryOnly = mode }
  notify()
}
