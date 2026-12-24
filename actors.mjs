// No graphics API or MOD conventions here. Coordinates are local to the
// actor's ground pivot. Transforms are column-major, direction then pose.
export const vertexStride = 12
export const positionUnits = 256

export function actorStorage(frame) {
  switch (frame.detail?.format) {
    case undefined:
      return frame.detail ? 'sheet' : 'atlas'
    case 'rig-v1':
      return 'rig'
    default:
      return 'atlas'
  }
}

function check(ok) {
  if (!ok) throw Error('Invalid actor rig')
}

// A face stores one complete RGB surface and a series of lossless replacements.
// Each run is a little-endian start pixel (u32), count (u16) and packed RGB.
// Validate every run at load time, even for expressions not currently on screen.
function patch(bytes, length, target) {
  const source = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let i = 0,
    previous = 0
  while (i < bytes.length) {
    check(i + 6 <= bytes.length)
    const start = source.getUint32(i, true) * 3
    const n = source.getUint16(i + 4, true) * 3
    i += 6
    check(start >= previous && n > 0 && start + n <= length && i + n <= bytes.length)
    if (target) target.set(bytes.subarray(i, i + n), start)
    previous = start + n
    i += n
  }
}

export function expressionRGB(surface, layer, target = new Uint8Array(surface.rgb.length)) {
  const { rgb, patches } = surface
  check(Number.isInteger(layer) && layer >= 0 && layer <= patches.length)
  check(
    target instanceof Uint8Array && target.length === rgb.length && target.buffer !== rgb.buffer,
  )
  target.set(rgb)
  if (layer) patch(patches[layer - 1], rgb.length, target)
  return target
}

// A component can be shared between different models, such as a head used
// with multiple outfits. A decoder can hand the returned slices to a GPU
// without expanding positions, normals, colours or triangle indices.
export function readRig(buffer, { directions, poses }) {
  check(buffer instanceof ArrayBuffer && buffer.byteLength >= 8)
  const length = new DataView(buffer).getUint32(0, true)
  check(length > 0 && length <= 65536 && length % 4 === 0 && length + 4 <= buffer.byteLength)
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length)))
  check(
    header?.version === 1 &&
      Array.isArray(header.nodes) &&
      header.nodes.length > 0 &&
      header.nodes.length <= 128,
  )
  check(Number.isInteger(directions) && directions > 0 && Number.isInteger(poses) && poses > 0)
  let offset = length + 4
  function take(Type, n) {
    const bytes = n * Type.BYTES_PER_ELEMENT
    check(n > 0 && Number.isSafeInteger(bytes) && offset + bytes <= buffer.byteLength)
    const result = new Type(buffer, offset, n)
    offset += bytes
    return result
  }

  const nodes = header.nodes.map(({ name, face, vertices, indices, frames }) => {
    check(typeof name === 'string' && typeof face === 'boolean')
    check(Number.isInteger(vertices) && vertices > 0 && vertices <= 65535)
    check(Number.isInteger(indices) && indices % 3 === 0 && indices > 0)
    check(frames === 1 || frames === directions * poses)
    const transforms = take(Float32Array, frames * 16)
    check(transforms.every(Number.isFinite))
    const data = take(Uint8Array, vertices * vertexStride)
    const triangles = take(Uint16Array, indices)
    for (let i = 0; i < triangles.length; i++) check(triangles[i] < vertices)
    if (indices % 2) offset += 2
    return { name, face, transforms, data, triangles }
  })

  let surface
  if (nodes.some((node) => node.face)) {
    const { width, height, layers } = header
    check([width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 4096))
    check(Array.isArray(layers) && layers.length > 0 && layers.length <= 64)
    check(layers.every((key) => typeof key === 'string') && new Set(layers).size === layers.length)
    const rgb = take(Uint8Array, width * height * 3)
    const sizes = header.patchBytes
    check(Array.isArray(sizes) && sizes.length === layers.length - 1)
    const patches = sizes.map((length) => {
      check(Number.isInteger(length) && length >= 0)
      const bytes = length ? take(Uint8Array, length) : new Uint8Array()
      patch(bytes, rgb.length)
      return bytes
    })
    surface = { width, height, layers, rgb, patches }
  }
  check(offset === buffer.byteLength)
  return { directions, poses, nodes, surface }
}

export function poseRig(rig, direction, pose, expression) {
  const { directions, poses } = rig
  check(Number.isInteger(direction) && direction >= 0 && direction < directions)
  check(Number.isInteger(pose) && pose >= 0 && pose < poses)
  const index = direction * poses + pose
  const layer = Math.max(0, rig.surface?.layers.indexOf(expression) ?? 0)
  const nodes = rig.nodes.map((node) => {
    const start = node.transforms.length === 16 ? 0 : index * 16
    return { node, transform: node.transforms.subarray(start, start + 16) }
  })
  return { nodes, layer }
}
