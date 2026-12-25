type Ink = { r: number, g: number, b: number, a: number }
export interface RasterText {
  content: string
  font_family: string
  font_size_px: number
  weight: number
  italic: boolean
  color: Ink
  align: 'Left' | 'Center' | 'Right'
  valign: 'Top' | 'Middle' | 'Bottom'
  box_w: number | null
  box_h: number | null
  line_height: number
  letter_spacing: number
  outline: { color: Ink, width: number } | null
  shadow: { color: Ink, offset_x: number, offset_y: number, blur: number } | null
}
