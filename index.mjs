// Grid space only. Direction indices run around the eight neighbours of a cell.
export const directions = [
  [1, 1],
  [1, 0],
  [1, -1],
  [0, -1],
  [-1, -1],
  [-1, 0],
  [-1, 1],
  [0, 1],
]

export function distance(a, b) {
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y))
}

function directionTo(a, b) {
  return directions.findIndex(([x, y]) => x === Math.sign(b.x - a.x) && y === Math.sign(b.y - a.y))
}

export function createGame({ tiles, player, entities }, rules) {
  const width = tiles[0]?.length
  if (!width || tiles.some((row) => row.length !== width)) throw Error('Invalid grid')
  const state = {
    player: { x: player.x, y: player.y, facing: player.facing ?? 0 },
    entities: entities.map(
      ({ id, tag, x, y, size = [1, 1], solid = true, facing = 0, active = true, follow = false }) => ({
        id,
        tag,
        x,
        y,
        size,
        solid,
        facing,
        active,
        ...(follow ? { follow } : {}),
      }),
    ),
    data: rules.initial?.() ?? {},
  }
  const ids = new Set()
  for (const item of state.entities) {
    if (!item.id || ids.has(item.id)) throw Error('Missing or duplicate entity ID')
    ids.add(item.id)
    if (item.size.length !== 2 || !item.size.every((n) => Number.isInteger(n) && n > 0 && n % 2))
      throw Error('Expected odd, positive footprint dimensions')
    if (!Number.isInteger(item.x) || !Number.isInteger(item.y) || tiles[item.y]?.[item.x] == null)
      throw Error(`Invalid position for ${item.id}`)
  }

  function passable(x, y) {
    const tile = tiles[y]?.[x]
    if (
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      tile == null ||
      !rules.walkable(tile, state, x, y)
    )
      return false
    return !state.entities.some(
      (e) =>
        e.active && e.solid && Math.abs(e.x - x) < e.size[0] / 2 && Math.abs(e.y - y) < e.size[1] / 2,
    )
  }
  if (!passable(player.x, player.y)) throw Error('Blocked spawn')

  function stepFrom({ x, y }, dir, free = passable) {
    const [dx, dy] = directions[dir]
    if (!free(x + dx, y + dy)) return null
    if (dx && dy && (!free(x + dx, y) || !free(x, y + dy))) return null
    return { x: x + dx, y: y + dy }
  }

  function move(dir) {
    if (rules.locked?.('move')) return { ok: false }
    const actor = state.player
    const dest = stepFrom(actor, dir)
    actor.facing = dir
    if (!dest) return { ok: false }
    // Each companion follows the previous actor's trail, including around corners.
    let trail = actor
    for (const e of state.entities) {
      if (!e.active || !e.follow) continue
      const old = { x: e.x, y: e.y }
      approach(e, trail)
      trail = old
    }
    Object.assign(actor, dest)
    return { ok: true, event: rules.enter?.(state) }
  }

  function nearby() {
    if (rules.locked?.()) return []
    return state.entities
      .filter((e) => e.active && distance(e, state.player) <= 1 && rules.canInteract?.(state, e))
      .sort(
        (a, b) =>
          distance(a, state.player) - distance(b, state.player) ||
          Number(directionTo(state.player, b) === state.player.facing) -
            Number(directionTo(state.player, a) === state.player.facing) ||
          Math.abs(a.x - state.player.x) +
            Math.abs(a.y - state.player.y) -
            Math.abs(b.x - state.player.x) -
            Math.abs(b.y - state.player.y),
      )
  }

  function interact(id) {
    const target = nearby().find((e) => id === undefined || id === e.id)
    if (!target) return { ok: false }
    const dir = directionTo(state.player, target)
    if (dir >= 0) state.player.facing = dir
    return { ok: true, event: rules.interact(state, target) }
  }

  // Sample the nearest cell on the line at each step along its longer axis.
  // A clear line already has the minimum step count, even for a ranged goal.
  function directRoute(start, goal, range) {
    const steps = distance(start, goal)
    const path = []
    let point = start
    for (let i = 1; i <= steps - range; i++) {
      const dir = directionTo(point, {
        x: start.x + Math.round(((goal.x - start.x) * i) / steps),
        y: start.y + Math.round(((goal.y - start.y) * i) / steps),
      })
      point = stepFrom(point, dir)
      if (!point) return null
      path.push(dir)
    }
    return path
  }

  function routeTo(goal, range = 0, start = state.player) {
    if (distance(start, goal) <= range) return []
    if (!Number.isFinite(range) || range < 0) return null
    if (range === 0 && !passable(goal.x, goal.y)) return null
    if (Number.isInteger(goal.x) && Number.isInteger(goal.y)) {
      const direct = directRoute(start, goal, Math.floor(range))
      if (direct) return direct
    }

    // Compare a whole BFS layer before expanding it. Among shortest routes
    // prefer fewer (slower) diagonals, then less total drift from the line.
    const dx = goal.x - start.x
    const dy = goal.y - start.y
    const better = (a, b) =>
      !b ||
      a.diagonals < b.diagonals ||
      (a.diagonals === b.diagonals && a.drift < b.drift)
    const free = cachedPassability()
    const key = (p) => p.y * width + p.x
    const seen = new Set()
    let layer = new Map([[key(start), { point: start, diagonals: 0, drift: 0 }]])
    while (layer.size) {
      const next = new Map()
      let best
      for (const k of layer.keys()) seen.add(k)
      for (const prev of layer.values()) {
        for (let dir = 0; dir < directions.length; dir++) {
          const point = stepFrom(prev.point, dir, free)
          if (!point || seen.has(key(point))) continue
          const node = {
            point,
            prev,
            dir,
            diagonals: prev.diagonals + (dir % 2 === 0 ? 1 : 0),
            drift: prev.drift + Math.abs(dx * (point.y - start.y) - dy * (point.x - start.x)),
          }
          if (!better(node, next.get(key(point)))) continue
          next.set(key(point), node)
          if (distance(goal, point) <= range && better(node, best)) best = node
        }
      }
      if (best) {
        const path = []
        for (let node = best; node.prev; node = node.prev) path.push(node.dir)
        return path.reverse()
      }
      layer = next
    }
    return null
  }

  function cachedPassability() {
    const cache = new Int8Array(width * tiles.length)
    return (x, y) => {
      if (x < 0 || x >= width || y < 0 || y >= tiles.length) return false
      const k = y * width + x
      if (!cache[k]) cache[k] = passable(x, y) ? 1 : -1
      return cache[k] === 1
    }
  }

  // Many non-solid actors can share one reverse BFS for a single simulation tick.
  function directionsTo(goal) {
    if (!passable(goal.x, goal.y)) return () => undefined
    const free = cachedPassability()
    const field = new Int8Array(width * tiles.length).fill(-1)
    const index = ({ x, y }) => y * width + x
    const queue = [goal]
    field[index(goal)] = -2
    for (let i = 0; i < queue.length; i++) {
      for (let d = 0; d < directions.length; d++) {
        const next = stepFrom(queue[i], d, free)
        if (!next || field[index(next)] !== -1) continue
        field[index(next)] = (d + 4) % 8
        queue.push(next)
      }
    }
    return (from) => {
      if (tiles[from.y]?.[from.x] == null) return
      const d = field[index(from)]
      if (d >= 0) return d
    }
  }

  function approach(actor, goal) {
    const dir = routeTo(goal, 0, actor)?.[0]
    if (dir == null) return
    Object.assign(actor, stepFrom(actor, dir), { facing: dir })
  }

  // One simulation step. Patrol cursors and positions belong to the saved map.
  function stepActors(moving = false) {
    const locked = rules.locked?.()
    if (!locked && rules.step?.(state)) return
    let leader = state.player
    for (const e of state.entities) {
      if (!e.active || e.solid) continue
      if (e.gather) {
        approach(e, e.gather)
        if (!distance(e, e.gather)) e.facing = e.gather.facing ?? directionTo(e, state.player)
        continue
      }
      if (locked) continue
      if (e.follow) {
        if (!moving && distance(e, leader) > 1) approach(e, leader)
        leader = e
      } else if (e.patrol?.length) {
        const i = e.waypoint ?? 0
        const [x, y, facing] = e.patrol[i]
        if (e.x === x && e.y === y) {
          if (facing != null) e.facing = facing
          e.waypoint = (i + 1) % e.patrol.length
        } else {
          const dir = routeTo({ x, y }, 0, e)?.[0]
          if (dir == null) continue
          const next = stepFrom(e, dir)
          if (
            distance(next, state.player) &&
            !state.entities.some((a) => a.active && a !== e && !distance(a, next))
          )
            Object.assign(e, next, { facing: dir })
          else e.waypoint = (i + 1) % e.patrol.length
        }
      }
    }
  }
  return { state, move, passable, stepFrom, routeTo, directionsTo, nearby, interact, stepActors }
}
