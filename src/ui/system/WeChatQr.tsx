import { useMemo } from 'react'
import makeQr from 'qrcode-generator'
import type { WeChatQr as QrPayload } from '../wechatTypes'

export default function WeChatQr({ value }: { value: QrPayload }) {
  const image = value.qrImageDataUrl
  const safeImage = image && image.length <= 512 * 1024 &&
    /^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(image) ? image : undefined
  const matrix = useMemo(() => {
    if (safeImage || !value.qrUrl || value.qrUrl.length > 2048) return undefined
    try {
      const qr = makeQr(0, 'M')
      qr.addData(value.qrUrl, 'Byte')
      qr.make()
      const size = qr.getModuleCount()
      const paths: string[] = []
      for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) {
          if (qr.isDark(row, col)) paths.push(`M${col + 4} ${row + 4}h1v1h-1z`)
        }
      }
      return { size: size + 8, path: paths.join('') }
    } catch {
      return undefined
    }
  }, [safeImage, value.qrUrl])
  if (safeImage) return <img className="wechat-qr-art" alt="WeChat connection QR code" src={safeImage}/>
  if (!matrix) return <p className="wb-error" role="alert">The QR code could not be displayed. Start pairing again.</p>
  return <svg className="wechat-qr-art" aria-label="WeChat connection QR code" role="img"
    viewBox={`0 0 ${matrix.size} ${matrix.size}`} shapeRendering="crispEdges">
    <rect width={matrix.size} height={matrix.size} fill="white"/>
    <path d={matrix.path} fill="#222321"/>
  </svg>
}
