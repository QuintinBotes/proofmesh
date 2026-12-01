/** UTF-8 byte offset of every UTF-16 code unit index, because Tree-sitter counts code units and the protocol counts bytes. */
export function byteOffsets(text: string): Uint32Array {
  const out = new Uint32Array(text.length + 1)
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    out[i] = bytes
    const c = text.charCodeAt(i)
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdbff ? 4 : c >= 0xdc00 && c <= 0xdfff ? 0 : 3
  }
  out[text.length] = bytes
  return out
}
