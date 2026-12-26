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

// Interactions address the closest occupied tile of a prop. Ordinary paths,
// pursuit and scripted movement still use an exact point when range is zero.
function nearestTile(target, from) {
  const size = target.size
  if (!size || (size[0] === 1 && size[1] === 1)) return target
  const w = (size[0] - 1) / 2, h = (size[1] - 1) / 2
  return {
    x: Math.min(target.x + w, Math.max(from.x, target.x - w)),
    y: Math.min(target.y + h, Math.max(from.y, target.y - h)),
  }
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

  function passable(x, y, moving) {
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
        e.active && e.solid && Math.abs(e.x - x) < e.size[0] / 2 &&
        Math.abs(e.y - y) < e.size[1] / 2 && !moving?.has(e.id),
    )
  }
  if (!passable(player.x, player.y)) throw Error('Blocked spawn')

  function stepFrom({ x, y }, dir, free = passable) {
    const [dx, dy] = directions[dir]
    if (!free(x + dx, y + dy)) return null
    if (dx && dy && (!free(x + dx, y) || !free(x, y + dy))) return null
    return { x: x + dx, y: y + dy }
  }

  // In a one-tile passage a reversal can leave a former leader behind the
  // tail. Rebuild the chain from neighbours without reordering saved entities.
  function companions(first) {
    const waiting = state.entities.filter((e) => e.active && e.follow)
    const chain = []
    let leader = first ?? state.player
    while (waiting.length) {
      let i = 0
      for (let j = 1; j < waiting.length; j++)
        if (distance(leader, waiting[j]) < distance(leader, waiting[i])) i = j
      leader = waiting.splice(i, 1)[0]
      chain.push(leader)
    }
    return chain
  }

  function move(dir) {
    if (rules.locked?.('move')) return { ok: false }
    const actor = state.player
    const dest = stepFrom(actor, dir)
    actor.facing = dir
    if (!dest) return { ok: false }
    // Each companion follows the previous actor's trail, including around corners.
    let trail = actor
    const swap = state.entities.find((e) => e.active && e.follow && !distance(e, dest))
    const party = companions(swap)
    const reserved = [dest, ...party]
    for (const e of party) {
      const old = { x: e.x, y: e.y }
      // Doubling back puts the player on a prior footprint. Let the tail
      // wait for a clear step instead of drawing two people on that tile.
      approach(e, trail, reserved)
      trail = old
    }
    Object.assign(actor, dest)
    return { ok: true, event: rules.enter?.(state) }
  }

  function canInteract(e) {
    return !!(e?.active && !rules.locked?.() && rules.canInteract?.(state, e))
  }

  function nearby() {
    if (rules.locked?.()) return []
    const player = state.player
    const tile = (e) => nearestTile(e, player)
    const facing = (e) => Number(directionTo(player, tile(e)) === player.facing)
    const steps = ({ x, y }) => Math.abs(x - player.x) + Math.abs(y - player.y)
    return state.entities
      .filter((e) => distance(tile(e), player) <= 1 && canInteract(e))
      .sort((a, b) =>
        distance(tile(a), player) - distance(tile(b), player) ||
        facing(b) - facing(a) || steps(tile(a)) - steps(tile(b)))
  }

  function interact(id) {
    const target = nearby().find((e) => id === undefined || id === e.id)
    if (!target) return { ok: false }
    const dir = directionTo(state.player, nearestTile(target, state.player))
    if (dir >= 0) state.player.facing = dir
    return { ok: true, event: rules.interact(state, target) }
  }

  // Sample the nearest cell on the line at each step along its longer axis.
  // A clear line already has the minimum step count, even for a ranged goal.
  function directRoute(start, goal, range, free) {
    const steps = distance(start, goal)
    const path = []
    let point = start
    for (let i = 1; i <= steps - range; i++) {
      const dir = directionTo(point, {
        x: start.x + Math.round(((goal.x - start.x) * i) / steps),
        y: start.y + Math.round(((goal.y - start.y) * i) / steps),
      })
      point = stepFrom(point, dir, free)
      if (!point) return null
      path.push(dir)
    }
    return path
  }

  function routeTo(goal, range = 0, start = state.player, avoid = []) {
    if (!Number.isFinite(range) || range < 0) return null
    const near = (p) => range > 0 ? nearestTile(goal, p) : goal
    const aim = near(start)
    if (distance(start, aim) <= range) return []
    const free = avoid.length
      ? (x, y) => passable(x, y) && !avoid.some((e) => e.x === x && e.y === y)
      : passable
    if (range === 0 && !free(goal.x, goal.y)) return null
    if (Number.isInteger(aim.x) && Number.isInteger(aim.y)) {
      const direct = directRoute(start, aim, Math.floor(range), free)
      if (direct) return direct
    }

    return search(start, aim, (p) => distance(near(p), p) <= range, cachedPassability(free))
  }

  function search(start, aim, reached, free) {
    // Compare a whole BFS layer before expanding it. Among shortest routes
    // prefer fewer (slower) diagonals, then less total drift from the line.
    const dx = aim.x - start.x
    const dy = aim.y - start.y
    const better = (a, b) =>
      !b ||
      a.diagonals < b.diagonals ||
      (a.diagonals === b.diagonals && a.drift < b.drift)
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
          if (reached(point) && better(node, best)) best = node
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

  // A cutscene commits the cast's final positions before it starts animating.
  // Ignore these reserved positions, but keep the scenery and corner checks.
  // Walking into a doorway or falling onto a prop is an authored exception.
  function detour(start, goal, moving) {
    if (![start.x, start.y, goal.x, goal.y].every(Number.isInteger)) return
    const free = (x, y) => passable(x, y, moving)
    if (!free(goal.x, goal.y) || directRoute(start, goal, 0, free)) return
    const route = search(start, goal, (p) => !distance(p, goal), cachedPassability(free))
    if (!route) return
    const points = [start]
    for (const dir of route) points.push({ ...stepFrom(points.at(-1), dir, free), dir })
    return points
  }

  function cachedPassability(free = passable) {
    const cache = new Int8Array(width * tiles.length)
    return (x, y) => {
      if (x < 0 || x >= width || y < 0 || y >= tiles.length) return false
      const k = y * width + x
      if (!cache[k]) cache[k] = free(x, y) ? 1 : -1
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

  function approach(actor, goal, occupied) {
    // Route gathered actors around the player for the entire walk. A follower
    // retracing a teammate's path waits if the next footprint is still taken.
    const dir = routeTo(goal, 0, actor, actor.solid ? occupied : undefined)?.[0]
    if (dir == null) return
    const next = stepFrom(actor, dir)
    if (occupied?.some((e) => !distance(e, next))) return
    Object.assign(actor, next, { facing: dir })
  }

  // One simulation step. Patrol cursors and positions belong to the saved map.
  function stepActors(moving = false) {
    const locked = rules.locked?.()
    if (!locked && rules.step?.(state)) return
    if (!locked && !moving) {
      let leader = state.player
      const party = companions()
      const reserved = [leader, ...party]
      for (const e of party) {
        if (!e.gather && distance(e, leader) > 1) approach(e, leader, reserved)
        leader = e
      }
    }
    for (const e of state.entities) {
      if (!e.active) continue
      if (e.gather) {
        approach(e, e.gather, e.solid ? [state.player] : undefined)
        if (!distance(e, e.gather)) e.facing = e.gather.facing ?? directionTo(e, state.player)
        continue
      }
      if (locked || e.follow) continue
      if (e.patrol?.length) {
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
  return { state, move, passable, stepFrom, routeTo, detour, directionsTo, nearby, canInteract, interact, stepActors }
}
