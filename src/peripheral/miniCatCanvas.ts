import type { PeripheralCat } from './peripheralState'

export const miniCatSize = { width: 42, height: 30 } as const

const shades = { W: '#F5F0E6', S: '#C5BFB2', M: '#958F83', D: '#514E49', K: '#171819' } as const
const face = [
  '..W..........W..', '..WW........WW..', '..WSW......WSW..', '..WSSWSSSSWSSW..',
  '.WWWWWWWMSWWWW.', 'WWWWWWWWWWWWWWWW', 'WWKWWWWWWWWWKWWW', 'WWKWWWWMWWWWKWWW',
  'SWWWWWWWWWWWWWWS', '.SWWWWWWWWWWWWS.', '..SSSSSSSSSSSS..',
]
const body = ['..SSSSSSSS..', '.SWWWWWWWS..', '.SWWWWWWWSS.', 'SSWWWWWWWWSS', '.SSWWSSWWSS.']

export function drawMiniCat(context: Pick<CanvasRenderingContext2D, 'fillRect' | 'fillStyle'>, mode: PeripheralCat) {
  const fill = (color: string, x: number, y: number, width: number, height: number) => {
    context.fillStyle = color
    context.fillRect(x, y, width, height)
  }
  const sprite = (rows: string[], left: number, top: number) => {
    for (const [y, row] of rows.entries()) for (let x = 0; x < row.length; x++) {
      const shade = shades[row[x] as keyof typeof shades]
      if (shade) fill(shade, left + x, top + y, 1, 1)
    }
  }

  fill('#171819', 0, 0, miniCatSize.width, miniCatSize.height)
  fill(shades.D, 6, 26, 30, 1)
  const sleeping = mode === 'IDLE' || mode === 'BREAK'
  const x = mode === 'HOLD' ? 6 : sleeping ? 7 : 10
  const y = sleeping ? 13 : 7
  sprite(body, x + 4, sleeping ? y + 6 : y + 10)
  sprite(face, x, y)

  if (sleeping) {
    fill(shades.W, x + 1, y + 6, 3, 2)
    fill(shades.W, x + 12, y + 6, 3, 2)
    fill(shades.K, x + 2, y + 7, 2, 1)
    fill(shades.K, x + 12, y + 7, 2, 1)
  }
  if (mode === 'HOLD') {
    fill('#FF4F00', 30, 7, 2, 8)
    fill('#FF4F00', 30, 17, 2, 2)
  } else if (mode === 'THINK') {
    fill(shades.S, 27, 7, 2, 2)
    fill(shades.M, 31, 5, 2, 2)
    fill(shades.D, 35, 4, 2, 2)
  } else if (mode === 'FOCUS') {
    fill(shades.M, 22, 18, 11, 5)
    fill(shades.K, 24, 19, 7, 2)
    fill(shades.S, 21, 23, 13, 1)
  } else if (mode === 'BREAK') {
    fill(shades.S, 26, 20, 6, 4)
    fill(shades.M, 32, 21, 2, 2)
    fill(shades.D, 28, 16, 1, 3)
  } else {
    fill(shades.M, 27, 9, 4, 1)
    fill(shades.M, 28, 10, 1, 1)
    fill(shades.M, 27, 11, 4, 1)
  }
}
