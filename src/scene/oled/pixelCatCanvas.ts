import { CanvasTexture, NearestFilter, SRGBColorSpace } from 'three'
import type { OledMode, VoiceState } from '../../core/deskStore'
import type { FocusState } from '../../core/focusState'

const width = 64
const height = 40

const ink = {
  '.': 'transparent',
  W: '#F5F0E6',
  S: '#C5BFB2',
  M: '#958F83',
  D: '#514E49',
  K: '#171819',
  O: '#FF4F00',
} as const

type Ink = keyof typeof ink
type PixelBrush = (x: number, y: number, w: number, h: number, color?: Ink) => void

const face = [
  '..WW..........WW..',
  '..WSW........WSW..',
  '..WSSW......WSSW..',
  '..WSSSWSSSSWSSSW..',
  '.WWWWWWWMMSWWWWWW.',
  '.WWWWWWWWMSWWWWWW.',
  'WWWWWWWWWWWWWWWWWW',
  'WWWWWWWWWWWWWWWWWW',
  'WWWWWWWWWWWWWWWWWW',
  '.SWWWWWWWWWWWWWWS.',
  '..SSSWWWWWWWWSSS..',
  '.....SSSSSSSS.....',
]

const sittingBody = [
  '.....SSSSSSS.....',
  '....SSWWWWWWW....',
  '...SSWWWWWWWWW...',
  '...SMWWWWWWWWWW..',
  '..SMMWWWWWWWWWWW.',
  '..SSWWWWWWWWWSWW.',
  '.SSMWWWWWWWWWSWW.',
  '.SMMWWWWWWWWWSWW.',
  '.SSWWWWWSWWWWSWW.',
  'SSSWWWWWSWWWWSWW.',
  '.SSSSSWWWSSSWWW..',
]

const glyphs: Record<string, string[]> = {
  '0': ['111','101','101','101','111'],
  '1': ['010','110','010','010','111'],
  '2': ['110','001','010','100','111'],
  '3': ['110','001','010','001','110'],
  '4': ['101','101','111','001','001'],
  '5': ['111','100','110','001','110'],
  '6': ['011','100','110','101','010'],
  '7': ['111','001','010','010','010'],
  '8': ['010','101','010','101','010'],
  '9': ['010','101','011','001','110'],
  ':': ['000','010','000','010','000'],
  '-': ['000','000','111','000','000'],
  '+': ['000','010','111','010','000'],
  '.': ['000','000','000','000','010'],
  '/': ['001','001','010','100','100'],
  'A': ['010','101','111','101','101'],
  'B': ['110','101','110','101','110'],
  'C': ['011','100','100','100','011'],
  'D': ['110','101','101','101','110'],
  'E': ['111','100','110','100','111'],
  'F': ['111','100','110','100','100'],
  'G': ['011','100','101','101','011'],
  'H': ['101','101','111','101','101'],
  'I': ['111','010','010','010','111'],
  'J': ['001','001','001','101','010'],
  'K': ['101','110','100','110','101'],
  'L': ['100','100','100','100','111'],
  'M': ['101','111','111','101','101'],
  'N': ['101','111','111','101','101'],
  'O': ['010','101','101','101','010'],
  'P': ['110','101','110','100','100'],
  'Q': ['010','101','101','110','011'],
  'R': ['110','101','110','101','101'],
  'S': ['011','100','010','001','110'],
  'T': ['111','010','010','010','010'],
  'U': ['101','101','101','101','111'],
  'V': ['101','101','101','101','010'],
  'W': ['101','101','111','111','101'],
  'X': ['101','101','010','101','101'],
  'Y': ['101','101','010','010','010'],
  'Z': ['111','001','010','100','111'],
}

function sprite(rect: PixelBrush, rows: string[], left: number, top: number) {
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const color = row[x] as Ink
      if (color !== '.') rect(left + x, top + y, 1, 1, color)
    }
  })
}

function drawFace(rect: PixelBrush, x: number, y: number, closed: boolean) {
  sprite(rect, face, x, y)
  rect(x + 4, y + 7, closed ? 3 : 2, closed ? 1 : 2, 'K')
  rect(x + 12, y + 7, closed ? 3 : 2, closed ? 1 : 2, 'K')
  rect(x + 8, y + 8, 2, 1, 'M')
  rect(x, y + 8, 3, 1, 'M')
  rect(x + 15, y + 8, 3, 1, 'M')
}

function drawTail(rect: PixelBrush, x: number, y: number, raised: boolean) {
  rect(x, y + 7, 7, 3, 'S')
  rect(x + 5, y + 4, 4, 5, 'S')
  rect(x + 7, y, 3, 6)
  rect(x + (raised ? 6 : 8), y - 2, 3, 3, 'M')
}

function label(rect: PixelBrush, text: string, left = 4, top = 3, color: Ink = 'M', heightScale = 1) {
  for (let i = 0; i < text.length; i++) {
    const glyph = glyphs[text[i]]
    if (!glyph) continue
    for (let y = 0; y < glyph.length; y++) {
      for (let x = 0; x < 3; x++) {
        if (glyph[y][x] === '1') rect(left + i * 4 + x, top + y * heightScale, 1, heightScale, color)
      }
    }
  }
}

type ClassicMode = Exclude<OledMode, 'VOICE' | 'DDL_COUNTDOWN' | 'PATROL' | 'FOCUS' | 'BREAK'>

const classicLabels: Record<ClassicMode, string> = {
  HOLD: 'HOLD', THINKING: 'THINK', CODING: 'CODE', TOOL_EXEC: 'EXEC', IDLE: 'IDLE',
}

function drawCat(rect: PixelBrush, status: ClassicMode, frame: number) {
  const slow = Math.floor(frame / 5) % 2 === 0
  const blink = frame % 36 > 33

  switch (status) {
    case 'IDLE': {
      const lift = slow ? 0 : 1
      // Curled hindquarters and a striped tail wrap around the sleeping face.
      rect(24, 23 + lift, 22, 10 - lift, 'S')
      rect(27, 20 + lift, 16, 12 - lift)
      rect(30, 18 + lift, 9, 4, 'S')
      rect(36, 19 + lift, 2, 3, 'M')
      rect(40, 21 + lift, 2, 3, 'M')
      rect(43, 25, 5, 6, 'S')
      rect(40, 30, 7, 3, 'M')
      rect(32, 31, 11, 3, 'S')
      rect(30, 31, 5, 2)
      drawFace(rect, 16, 19 + lift, frame % 52 < 36 || blink)
      rect(15, 31, 8, 2, 'S')
      rect(21, 32, 7, 2)
      if (frame % 32 < 24) {
        const z = Math.floor((frame % 32) / 8)
        rect(38 + z, 13 - z, 3, 1, 'M')
        rect(39 + z, 14 - z, 1, 1, 'M')
        rect(38 + z, 15 - z, 3, 1, 'M')
      }
      return
    }
    case 'THINKING':
    case 'CODING':
    case 'TOOL_EXEC': {
      const x = status === 'TOOL_EXEC' ? 12 : 19
      drawTail(rect, x + 14, 23, slow)
      sprite(rect, sittingBody, x + 1, 23)
      drawFace(rect, x, 13, blink)
      if (status === 'THINKING') {
        for (let i = 0; i < 3; i++) {
          rect(40 + i * 4, 15 - (i % 2), 2, 2, Math.floor(frame / 3) % 3 === i ? 'W' : 'M')
        }
      }
      if (status === 'CODING') {
        rect(x + 2, 13, 14, 2, 'M')
        rect(x, 15, 3, 7, 'M')
        rect(x + 15, 15, 3, 7, 'M')
        rect(x, 19, 3, 3, 'D')
        rect(x + 15, 19, 3, 3, 'D')
        rect(27, 31, 21, 4, 'M')
        rect(26, 34, 23, 2, 'S')
        for (let k = 0; k < 6; k++) rect(28 + k * 3, 32, 2, 1, 'K')
        rect(27, 28 + (frame % 2), 4, 3)
        rect(35, 29 - (frame % 2), 4, 3)
      }
      if (status === 'TOOL_EXEC') {
        rect(40, 18, 14, 12, 'M')
        rect(41, 19, 12, 9, 'K')
        for (let j = 0; j < 3; j++) rect(42, 20 + j * 3, 2 + ((Math.floor(frame / 2) + 5 * j) % 8), 1, 'S')
        rect(45, 30, 3, 3, 'M')
        rect(42, 33, 10, 1, 'M')
        if (slow) rect(51, 29, 1, 1)
      }
      return
    }
    case 'HOLD': {
      // A close-up brings the ears and paws right up to the glass.
      const close: PixelBrush = (x, y, w, h, color) => rect(6 + x * 2, 11 + y * 2, w * 2, h * 2, color)
      drawFace(close, 0, 0, blink)
      rect(16, 32, 17, 5, 'S')
      rect(38, 15 + Number(slow), 14, 15, 'O')
      rect(44, 18 + Number(slow), 2, 6, 'K')
      rect(44, 26 + Number(slow), 2, 2, 'K')
      rect(38, 29, 4, 4)
      rect(50, 27 + Number(slow), 3, 3)
      return
    }
  }
}

export interface OledDisplayState {
  mode: OledMode
  voiceState: VoiceState
  micHot: boolean
  level: number
  bands: readonly number[]
  deadline: { label: string; dueAt?: number } | null
  now: number
  focus?: FocusState
  deliveredSlots?: number
}

function alertCat(rect: PixelBrush, x: number, y: number, blink: boolean, twitch = false) {
  sprite(rect, sittingBody, x + 1, y + 10)
  drawFace(rect, x, y, blink)
  if (twitch) {
    rect(x + 15, y - 1, 2, 1)
    rect(x + 14, y, 1, 1, 'D')
  }
}

function drawVoice(rect: PixelBrush, display: OledDisplayState, frame: number) {
  label(rect, display.voiceState === 'listening' ? 'LISTEN' : display.voiceState === 'speaking' ? 'SPEAK' : 'THINK')
  if (display.micHot) rect(39, 4, 2, 2, 'W')
  const beat = Math.floor(frame / 3)
  alertCat(rect, 7, 13, beat % 41 === 39, beat % 38 === 24)
  rect(32, 16, 1, 16, 'D')
  for (let i = 0; i < 8; i++) {
    const band = display.bands[i]
    const magnitude = (Number.isFinite(band) ? band : display.level) || 0
    const segments = 1 + Math.round(8 * Math.max(0, Math.min(1, magnitude)))
    for (let segment = 0; segment < segments; segment++) {
      rect(35 + i * 3, 31 - segment * 2, 2, 1, segments > 1 ? segment === segments - 1 ? 'W' : 'S' : 'D')
    }
  }
}

function deadlineText(dueAt: number | undefined, now: number) {
  if (dueAt === undefined || !Number.isFinite(dueAt)) return 'DUE NOW'
  const minutes = Math.max(0, Math.ceil((dueAt - now) / 60_000))
  const hours = Math.floor(minutes / 60)
  return hours > 99 ? 'T-99H+' : 'T-' + String(hours).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0')
}

function drawDeadline(rect: PixelBrush, display: OledDisplayState, frame: number) {
  label(rect, 'DDL')
  const name = display.deadline?.label.toUpperCase().replace(/[^A-Z0-9 -]/g, ' ').replace(/\s+/g, ' ').trim() || 'TODO'
  label(rect, deadlineText(display.deadline?.dueAt, display.now), 4, 13, 'W', 2)
  label(rect, name.length > 8 ? name.slice(0, 7) + '.' : name, 4, 28, 'S')
  rect(38, 12, 1, 21, 'D')
  alertCat(rect, 42, 13, frame % 41 > 38)
}

function drawPatrol(rect: PixelBrush, frame: number) {
  label(rect, 'PATROL')
  rect(30, 7, 12, 1, 'D')
  const scan = Math.floor(frame / 2) % 20
  const x = 30 + (scan < 10 ? scan : 19 - scan)
  rect(x, 4, 1, 4, 'M')
  rect(x + 1, 7, 1, 1, 'S')
  drawTail(rect, 40, 24, false)
  alertCat(rect, 25, 13, frame % 45 > 42)
}

function drawFocus(rect: PixelBrush, display: OledDisplayState, frame: number, ctx: CanvasRenderingContext2D) {
  const onBreak = display.mode === 'BREAK'
  const focus = display.focus
  const animation = focus?.phase === 'paused' ? 0 : frame
  label(rect, onBreak ? 'BREAK' : 'FOCUS')
  if (focus?.phase === 'paused') {
    rect(27, 4, 1, 3, 'M')
    rect(29, 4, 1, 3, 'M')
  }
  if (onBreak) {
    const sip = animation % 42 > 31
    alertCat(rect, 2, 10 + Number(sip), sip || animation % 46 > 43)
    rect(18, 27 - Number(sip) * 4, 7, 5, 'S')
    rect(25, 27 - Number(sip) * 4, 2, 3, 'M')
    rect(16, 32, 11, 1, 'D')
    if (animation % 6 < 4) {
      rect(21, 24 - Number(sip) * 4, 1, 2, 'M')
      rect(22, 23 - Number(sip) * 4, 1, 1, 'D')
    }
  } else {
    const compact: PixelBrush = (x, y, w, h, color) => rect(x - 17, y - 3, w, h, color)
    drawCat(compact, 'CODING', animation)
  }
  const originalName = focus?.label.trim() ?? ''
  const name = originalName.toUpperCase().replace(/[^A-Z0-9 -]/g, ' ').replace(/\s+/g, ' ').trim()
  const generic = !originalName || /^focus$/i.test(originalName) || onBreak && /^break$/i.test(originalName)
  const rounds = focus?.targetRounds ?? 0
  const round = Math.min(rounds, Math.max(1, (focus?.completedRounds ?? 0) + 1))
  const labelLeft = 35
  let readout: string
  if (generic && onBreak) {
    readout = 'SHORT BREAK'
    label(rect, 'SHORT', labelLeft, 14, 'S')
    label(rect, 'BREAK', labelLeft, 20, 'S')
  } else if (generic) {
    const heading = round ? 'ROUND' : 'DEEP'
    const detail = round ? round + '/' + rounds : 'WORK'
    readout = heading + ' ' + detail
    const left = 29
    label(rect, heading, left, 17, 'S')
    label(rect, detail, left + heading.length * 4 + 2, 17, 'S')
  } else if (/[^\x00-\x7f]/.test(originalName)) {
    const characters = Array.from(originalName)
    readout = characters.length > 4 ? characters.slice(0, 3).join('') + '…' : originalName
    ctx.fillStyle = ink.S
    ctx.font = '8px sans-serif'
    ctx.textBaseline = 'top'
    ctx.fillText(readout, labelLeft, 16, width - labelLeft - 3)
  } else {
    readout = name.length > 7 ? name.slice(0, 6) + '.' : name || 'SESSION'
    label(rect, readout, labelLeft, 17, 'S')
  }
  const elapsed = focus?.durationSec ? 1 - focus.remainingSec / focus.durationSec : 0
  rect(36, 28, 24, 2, 'D')
  rect(36, 28, Math.max(0, Math.min(24, Math.round(elapsed * 24))), 2, onBreak ? 'S' : 'W')
  return readout
}

export function createPixelCatDisplay() {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('Mattie requires a 2D canvas for the OLED display.')
  ctx.imageSmoothingEnabled = false

  const texture = new CanvasTexture(canvas)
  texture.generateMipmaps = false
  texture.minFilter = NearestFilter
  texture.magFilter = NearestFilter
  texture.colorSpace = SRGBColorSpace
  const rect: PixelBrush = (x, y, w, h, color = 'W') => {
    ctx.fillStyle = ink[color]
    ctx.fillRect(x, y, w, h)
  }

  const draw = (display: OledDisplayState, frame: number, slot: number) => {
    ctx.fillStyle = '#0B0C0E'
    ctx.fillRect(0, 0, width, height)
    for (let i = 0; i < 4; i++) {
      const x = 46 + i * 4
      const color = i === slot ? 'W' : 'S'
      if ((display.deliveredSlots ?? 0) & (1 << i)) {
        rect(x, 6, 1, 1, color)
        rect(x + 1, 7, 1, 1, color)
        rect(x + 2, 5, 1, 2, color)
      } else {
        rect(x, 5, 2, 2, i === slot ? 'W' : 'D')
      }
    }
    rect(15, 36, 34, 1, 'D')
    let readout = ''
    switch (display.mode) {
      case 'VOICE': drawVoice(rect, display, frame); break
      case 'DDL_COUNTDOWN': drawDeadline(rect, display, frame); break
      case 'PATROL': drawPatrol(rect, frame); break
      case 'FOCUS':
      case 'BREAK': readout = drawFocus(rect, display, frame, ctx); break
      default: label(rect, classicLabels[display.mode]); drawCat(rect, display.mode, frame)
    }
    texture.needsUpdate = true
    return readout
  }

  draw({ mode: 'IDLE', voiceState: 'idle', micHot: false, level: 0, bands: [], deadline: null, now: 0 }, 0, 0)
  return { texture, draw, dispose: () => texture.dispose() }
}
