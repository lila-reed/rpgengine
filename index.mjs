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

  // BFS shares collision rules with move(). An empty route means already there.
  function routeTo(goal, range = 0, start = state.player) {
    const queue = [{ point: start, path: [] }]
    const key = (p) => p.y * width + p.x
    const seen = new Set([key(start)])
    for (let i = 0; i < queue.length; i++) {
      const { point, path } = queue[i]
      if (distance(goal, point) <= range) return path
      for (let dir = 0; dir < directions.length; dir++) {
        const next = stepFrom(point, dir)
        if (!next || seen.has(key(next))) continue
        seen.add(key(next))
        queue.push({ point: next, path: [...path, dir] })
      }
    }
    return null
  }
  // Many non-solid actors can share one reverse BFS for a single simulation tick.
  function directionsTo(goal) {
    if (!passable(goal.x, goal.y)) return () => undefined
    const cache = new Int8Array(width * tiles.length)
    const field = new Int8Array(cache.length).fill(-1)
    const index = ({ x, y }) => y * width + x
    function free(x, y) {
      if (x < 0 || x >= width || y < 0 || y >= tiles.length) return false
      const k = y * width + x
      if (!cache[k]) cache[k] = passable(x, y) ? 1 : -1
      return cache[k] === 1
    }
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
