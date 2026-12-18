/** 时间线与任务详情共用文件卡片；内容只在用户明确预览或下载时读取。 */
import { useEffect, useMemo, useRef, useState, type Ref } from 'react'
import type { StudioAssetSummary } from '../studio/protocol.ts'
import { fetchAssetContent, setAssetPinned, StudioApiError } from './api.ts'
import { createQuery, useQuery } from './query.ts'
import { Button, CopyTechId, FailureNotice, QueryStatus, useAction, useStudio } from './ui.tsx'

export function formatBytes(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const
  let i = 0, size = bytes
  while (size >= 1024 && i < units.length - 1) { size /= 1024; i++ }
  return `${Number(size.toFixed(1))} ${units[i]}`
}

const raster = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const plain = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json'])
const previewBytes = 64 * 1024
function BlobImage({ blob, alt }: { blob: Blob; alt: string }) {
  const [src, setSrc] = useState<string>()
  useEffect(() => {
    const url = URL.createObjectURL(blob)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [blob])
  return src && <img className="as-asset-image" src={src} alt={alt} />
}
function AssetPreview({ asset }: { asset: StudioAssetSummary }) {
  const { t } = useStudio()
  const { assetId, mimeType } = asset
  const query = useMemo(() => createQuery(async signal => {
    const isText = plain.has(mimeType)
    const content = await fetchAssetContent(assetId, signal, isText ? previewBytes : undefined)
    // Blob URL 不继承宿主响应的 CSP；只将已核对 MIME 的光栅图交给 img，文本（含 Markdown）始终转义展示。
    if (content.mimeType !== mimeType || !(isText || raster.has(mimeType))) throw new StudioApiError('badResponse', 200)
    return isText ? { text: await content.blob.text() } : { image: content.blob }
  }), [assetId, mimeType])
  const result = useQuery(query)
  return <div className="as-asset-preview"><QueryStatus query={result} reload={query.reload} />
    {result.data?.image && <BlobImage blob={result.data.image} alt={asset.filename} />}
    {result.data?.text !== undefined && <><pre tabIndex={0}>{result.data.text}</pre>
      {asset.sizeBytes > previewBytes && <p className="as-muted">{t('assetPreviewTruncated', { size: formatBytes(previewBytes) })}</p>}</>}
  </div>
}

export function AssetCard({ asset, onPinned, showSourcePath, mergePatchRef }: {
  asset: StudioAssetSummary; onPinned?: (asset: StudioAssetSummary) => void; showSourcePath?: boolean; mergePatchRef?: Ref<HTMLDivElement>
}) {
  const { t } = useStudio(), action = useAction()
  const [open, setOpen] = useState(false)
  const downloadRequest = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => downloadRequest.current?.abort(), [])
  const available = asset.state === 'available', preview = available && asset.safeInline && (raster.has(asset.mimeType) || plain.has(asset.mimeType))
  const download = () => action.run(async () => {
    const controller = downloadRequest.current = new AbortController()
    const { blob, filename } = await fetchAssetContent(asset.assetId, controller.signal)
    if (controller.signal.aborted) return
    // 下载链接不保留可执行 MIME；即使浏览器未采用 download 属性，也不把 HTML/SVG 当作同源文档打开。
    const link = document.createElement('a'), url = URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream'))
    try {
      link.href = url; link.download = filename || asset.filename; link.hidden = true
      document.body.append(link); link.click()
    } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 0) }
  })
  return <div className="as-asset" role="group" aria-label={asset.filename} ref={mergePatchRef}
    tabIndex={mergePatchRef ? -1 : undefined} data-merge-patch={mergePatchRef ? true : undefined}>
    <strong>{asset.filename}</strong>
    {asset.label && asset.label !== asset.filename && <span>{asset.label}</span>}
    {showSourcePath && asset.storageMode === 'reference' && asset.sourcePath && <code className="as-muted">{asset.sourcePath}</code>}
    <div className="as-asset-meta as-muted">
      <span>{formatBytes(asset.sizeBytes)}</span><span>{t(`assetMode.${asset.storageMode}`)}</span><span>{t(`assetOrigin.${asset.originChannel}`)}</span>
      {mergePatchRef && <span>{t('taskPatch')}</span>}
      {!available && <span data-tone={asset.state === 'expired' ? 'muted' : 'warn'}>{t(`assetState.${asset.state}`)}</span>}
    </div>
    <div className="as-actions">
      {preview && <Button aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? 'assetClosePreview' : 'assetPreview')}</Button>}
      <Button disabled={!available || action.busy} onClick={() => void download()}>{t('assetDownload')}</Button>
      {onPinned && <Button aria-pressed={asset.pinned} title={t(asset.pinned ? 'assetUnpin' : 'assetPin')}
        disabled={action.busy || (asset.state === 'expired' && !asset.pinned)} onClick={() => void action.run(async () => {
        const receipt = await setAssetPinned(asset.assetId, !asset.pinned)
        if (receipt.assetId !== asset.assetId || receipt.pinned === asset.pinned) throw new StudioApiError('badResponse', 200)
        onPinned(receipt)
      })}>{t(asset.pinned ? 'assetPinned' : 'assetPin')}</Button>}
      <CopyTechId value={asset.assetId} />
    </div>
    {action.failure !== undefined && <FailureNotice failure={action.failure} />}
    {preview && open && <AssetPreview asset={asset} />}
  </div>
}
