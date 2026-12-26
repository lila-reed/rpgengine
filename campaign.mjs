import { createGame } from './index.mjs'

// Map state is local. Inventory, flags and ordered quest progress cross map boundaries.
export function createCampaign(data, scripts, resolveMap, saved) {
  let hooks = { rules: {} }
  for (const script of scripts) {
    // Story projects opt out of the base game's legacy rules. Extensions can
    // still replace any hook, including movement, interaction and presentation.
    if (data.mode === 'story' && !script.extend) {
      if (script.onEvent) hooks.onEvent = script.onEvent
      continue
    }
    const next = script.extend?.(hooks, data) ?? script
    hooks = { ...hooks, ...next, rules: { ...hooks.rules, ...next.rules } }
  }
  const world = structuredClone(saved?.world ?? { inventory: {}, flags: {}, progress: {}, used: {} })
  const states = structuredClone(saved?.states ?? {})
  const migrated = saved && hooks.migrateSave?.(world, states, data, saved.mapId)
  let mapId, game, map
  // Sequence cursors and actor positions are plain data, independent of frame rate.
  function ready(event) {
    if (!event?.delayFrom) return true
    const start = world.flags[event.delayFrom]
    return Number.isFinite(start) &&
      ((event.skipDelayFlag && world.flags[event.skipDelayFlag]) || Date.now() - start >= event.delayMs)
  }
  function available(id) {
    const event = data.events?.[id]
    return event && ready(event) && !(event.once && world.used[id]) &&
      (!event.condition || world.flags[event.condition]) &&
      (!event.unless || !world.flags[event.unless])
  }
  function currentStep(id = mapId) {
    for (const [key, q] of Object.entries(data.quests ?? {})) {
      if (q.after && world.progress[q.after] !== data.quests[q.after]?.steps.length) continue
      const step = q.steps?.[world.progress[key] ?? 0]
      if (step?.target && (step.map || 'main') === id && ready(data.events[step.event])) return step
    }
  }
  const chapters = new Map()
  for (const [chapter, names] of Object.entries(data.mainDialogue ?? {}))
    for (const name of names) chapters.set(name, chapter)
  function recordLine(name, cue) {
    const chapter = chapters.get(name)
    if (!chapter || !cue?.text || !data.dialogueSpeakers?.includes(cue.speaker)) return
    const { speaker, text, face, translation } = cue
    ;(world.log ??= []).push({
      chapter,
      speaker,
      text,
      ...(face && { face }),
      ...(translation && { translation }),
    })
  }
  function setCue(name, index, state) {
    const cue = data.sequences?.[name]?.[index]
    if (!cue) {
      if (!index) throw Error('空剧情段落 ' + name)
      delete world.sequence
      return
    }
    const cursor = { name, index }
    world.sequence = cursor
    recordLine(name, cue)
    if (cue.flags) Object.assign(world.flags, cue.flags)
    if (cue.timestamp) world.flags[cue.timestamp] = Date.now()
    for (const [id, patch] of Object.entries(cue.actors ?? {})) {
      const actor = id === 'player' ? state.player : state.entities.find((a) => a.id === id)
      if (!actor) throw Error('找不到剧情角色 ' + id)
      if (cue.walk && patch.x != null && patch.y != null)
        (cursor.origins ??= {})[id] = { x: actor.x, y: actor.y }
      Object.assign(actor, patch)
    }
    if (cue.actor) {
      const e = cue.actor === 'player' ? state.player : state.entities.find((e) => e.id === cue.actor)
      if (!e) throw Error('找不到剧情角色 ' + cue.actor)
      if (cue.walk) cursor.from = { x: e.x, y: e.y }
      Object.assign(e, cue.set)
    }
  }
  function currentCue() {
    const cursor = world.sequence
    return cursor && data.sequences[cursor.name][cursor.index]
  }
  function advance() {
    const cue = currentCue()
    if (!cue) return
    const { name, index } = world.sequence
    if (cue.travel) {
      const p = cue.travel
      delete world.sequence
      return open(p.to, p)
    }
    if (cue.nextEvent) {
      delete world.sequence
      dispatch([cue.nextEvent], game.state)
    } else if (cue.next) setCue(cue.next, 0, game.state)
    else setCue(name, index + 1, game.state)
  }
  function openPhone(now = Date.now(), base) {
    const config = data.phone
    if (!config || (config.unlockFlag && !world.flags[config.unlockFlag])) return
    if (map.hidePockets) return
    if (config.offFlag && world.flags[config.offFlag]) return { type: 'off' }
    const id = world.phone?.screen ?? config.screen
    const page = config.screens[id]
    if (!page) throw Error('未知手机页面 ' + id)
    const device = (world.phone ??= { screen: id })
    if (page.type === 'countdown') {
      device.deadline ??= now + page.duration * 1000
      if (page.maxAwayFraction != null && device.lastSeen != null) {
        const remaining = Math.max(0, device.deadline - device.lastSeen)
        const gap = Math.max(0, now - device.lastSeen)
        const limit = Math.floor(remaining * Math.min(1, Math.max(0, page.maxAwayFraction)))
        device.deadline = now + remaining - Math.min(gap, limit)
      }
      const old = device.base ?? 60
      if (base && base !== old) {
        // Keep the visible digits and fractional second when changing clock radix.
        const remaining = Math.max(0, device.deadline - now)
        const ticks = Math.ceil(remaining / 1000)
        const hours = Math.floor(ticks / old ** 2)
        const minutes = Math.floor(ticks / old) % old
        const converted = hours * base ** 2 + minutes * base + (ticks % old)
        device.deadline = now + remaining + (converted - ticks) * 1000
        device.base = base
      }
      device.lastSeen = now
    }
    return { ...page, ...device }
  }
  function trigger(when, state, target) {
    const results = []
    const obj = target && map.entities.find((e) => e.id === target.id)
    const matches = Object.values(data.triggers ?? {}).filter(
      (t) =>
        t.when === when &&
        (t.map || 'main') === mapId &&
        (!t.flag || world.flags[t.flag]) &&
        (when !== 'enter' ||
          (state.player.x >= t.x &&
            state.player.x < t.x + (t.width ?? 1) &&
            state.player.y >= t.y &&
            state.player.y < t.y + (t.height ?? 1))) &&
        (when !== 'interact' || !t.target || t.target === target?.id),
    )
    const ids = new Set([target?.event ?? obj?.event, ...matches.map((t) => t.event)].filter(Boolean))
    const step = currentStep()
    if (target && target.id === step?.target) ids.add(step.event)
    if (obj) {
      if (obj.type === 'item') {
        target.active = false
        const key = obj.def || target.id
        world.inventory[key] = (world.inventory[key] ?? 0) + 1
      }
      if (obj.dialogue || obj.sound || obj.music)
        results.push({ dialogue: obj.dialogue, sound: obj.sound, music: obj.music })
    }
    return dispatch(ids, state, target, results)
  }
  function dispatch(ids, state, target, results = []) {
    for (const id of ids) {
      const event = data.events?.[id]
      if (!available(id)) continue
      world.used[id] = true
      if (event.flag) world.flags[event.flag] = event.value ?? true
      if (event.phoneBase) openPhone(Date.now(), event.phoneBase)
      if (event.item)
        world.inventory[event.item] = (world.inventory[event.item] ?? 0) + (event.amount ?? 1)
      for (const [key, amount] of Object.entries(event.items ?? {})) {
        world.inventory[key] = (world.inventory[key] ?? 0) + amount
      }
      let complete = false
      for (const [key, q] of Object.entries(data.quests ?? {})) {
        const index = world.progress[key] ?? 0
        if (q.steps[index]?.event === id) {
          world.progress[key] = index + 1
          complete ||= index + 1 === q.steps.length
        }
      }
      const result = {
        ...event,
        complete,
        ...hooks.onEvent?.(id, { state, world, mapId, data, target, game }),
      }
      if (result.sequence) setCue(result.sequence, 0, state)
      else results.push(result)
    }
    return results
  }
  function combine(...events) {
    const batch = events.flat().filter(Boolean)
    return batch.length ? { batch } : undefined
  }
  function open(id, arrival) {
    const next = resolveMap(id)
    const base = hooks.rules
    const objects = new Map(next.entities.map((e) => [e.id, e]))
    const triggers = Object.values(data.triggers ?? {}).filter(
      (t) => t.when === 'interact' && (t.map || 'main') === id,
    )
    function interactive(actor, check = true) {
      const obj = objects.get(actor.id) ?? actor
      const event = actor.event ?? obj.event
      return obj.dialogue || obj.sound || obj.music || obj.type === 'item' ||
        (event && (!check || available(event))) ||
        triggers.some((t) => (!t.target || t.target === actor.id) &&
          (!check || ((!t.flag || world.flags[t.flag]) && available(t.event))))
    }
    for (const e of next.entities) if (interactive(e, false)) e.prompt ||= e.title || '互动'
    function advanceActors(state, moved) {
      const result = hooks.onStep?.({ state, moved, world, data, mapId: id, game: instance })
      if (result?.event) {
        dispatch([result.event], state)
        return true
      }
      if (!result?.sequence) return false
      setCue(result.sequence, 0, state)
      return true
    }
    const rules = {
      locked: (action) =>
        world.sequence
          ? !(action === 'move' && currentCue().allowMove)
          : action === 'move' && !!next.scriptedMovement,
      initial: () => base.initial?.(world, data, id) ?? {},
      walkable: (tile, s, x, y) =>
        data.terrain?.[tile]?.walkable ??
        base.walkable?.(tile, s, x, y, world, data) ??
        ['.', '='].includes(tile),
      canInteract: (s, e) =>
        e.interactive !== false &&
        (!e.gather || (e.x === e.gather.x && e.y === e.gather.y)) &&
        (e.id === currentStep(id)?.target ||
          interactive(e) ||
          base.canInteract?.(s, e, world, data)),
      interact: (s, e) =>
        combine(
          base.canInteract?.(s, e, world, data) && base.interact?.(s, e, world, data),
          trigger('interact', s, e),
        ),
      step: (state) => advanceActors(state, false),
      enter(s) {
        if (world.sequence || advanceActors(s, true)) return
        const portal = next.portals?.find((p) => p.x === s.player.x && p.y === s.player.y)
        return combine(base.enter?.(s, world, data), trigger('enter', s), portal && { portal })
      },
    }
    const instance = createGame(next, rules)
    // A retry can rebuild just the destination, leaving the rest of the save intact.
    const restored = !!states[id] && !arrival?.fresh
    if (restored) {
      const old = states[id]
      if (
        old.entities.length !== instance.state.entities.length ||
        old.entities.some((e, i) => e.id !== instance.state.entities[i].id)
      )
        throw Error('存档与当前地图版本不兼容')
      Object.assign(instance.state, structuredClone(old))
    }
    if (arrival) {
      if (!instance.passable(arrival.tx, arrival.ty)) throw Error('切换点落地位置不可通行')
      Object.assign(instance.state.player, { x: arrival.tx, y: arrival.ty })
    }
    if (game) states[mapId] = game.state
    mapId = id
    game = instance
    map = next
    states[id] = game.state
    const events = !arrival && saved && restored ? [] : trigger('start', game.state)
    return { game, map, events }
  }
  const start = open(migrated?.mapId ?? saved?.mapId ?? data.startMap ?? 'main')
  if (migrated?.event && !world.sequence) dispatch([migrated.event], game.state)
  else if (saved && !world.log && world.sequence) recordLine(world.sequence.name, currentCue())
  return {
    world,
    start,
    hooks,
    travel: (p) => open(p.to, p),
    currentStep,
    // Only active play time is supplied by the host. Save clocks as durations.
    elapse(ms) {
      if (!hooks.onTime || !Number.isFinite(ms) || ms <= 0) return
      const result = hooks.onTime({ ms, world, state: game.state, mapId, data })
      if (result?.sequence) setCue(result.sequence, 0, game.state)
    },
    get phoneUnlocked() {
      return (
        !map.hidePockets &&
        !!data.phone &&
        (!data.phone.unlockFlag || !!world.flags[data.phone.unlockFlag])
      )
    },
    openPhone,
    activity() {
      if (currentCue()?.device === 'activity')
        return hooks.activity?.({ world, data, state: game.state, mapId })
    },
    respond(value) {
      if (currentCue()?.device !== 'activity') return
      const result = hooks.onAction?.(value, { world, data, state: game.state, mapId })
      if (result?.sequence) setCue(result.sequence, 0, game.state)
      else if (result?.done) advance()
    },
    closePhone(now = Date.now()) {
      if (data.phone?.offFlag && world.flags[data.phone.offFlag]) return
      const device = world.phone
      if (device?.deadline != null) device.lastSeen = Math.max(device.lastSeen ?? now, now)
    },
    currentCue,
    advance,
    snapshot: () => structuredClone({ mapId, world, states }),
  }
}
