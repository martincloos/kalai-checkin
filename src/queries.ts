import type { SupabaseClient } from '@supabase/supabase-js'
import type {
  ActiveWindow,
  BatchEntry,
  Boat,
  BoatCheckState,
  CheckinHistoryEntry,
  CheckinWindow,
  CrewMember,
  DeclarantAssignment,
  DeclarantCandidate,
  EventClass,
  NewCheckinWindow,
} from './types'

// Este paquete NUNCA crea su propio cliente de Supabase: lo recibe. Coach
// Data y management-site ya tienen el suyo configurado (persistencia de
// sesión, storage, env vars propias) y hablan con el mismo proyecto, así
// que crear otro acá significaría una segunda sesión desincronizada.
//
// Todo vive en el schema `kalai`, de ahí el .schema('kalai') en cada
// consulta.
const SCHEMA = 'kalai'

function k(supabase: SupabaseClient) {
  return supabase.schema(SCHEMA)
}

/**
 * Las asignaciones propias. Se filtra por usuario a propósito y no se confía
 * en la RLS: quien además es staff o administrador puede leer todas las del
 * evento, y esta es la vista del declarante, no la del staff.
 */
async function listMyAssignments(
  supabase: SupabaseClient,
): Promise<{ entrant_id: string; event_id: string; class_id: string | null }[]> {
  const { data: auth } = await supabase.auth.getSession()
  const userId = auth.session?.user.id
  if (!userId) return []

  const { data, error } = await k(supabase)
    .from('entrant_declarants')
    .select('entrant_id, event_entrants!inner(event_id, class_id)')
    .eq('user_id', userId)
  if (error) throw error

  // PostgREST devuelve el embed como objeto o como array según cómo
  // infiera la cardinalidad de la relación; se contemplan los dos.
  return ((data ?? []) as Array<Record<string, unknown>>).flatMap((row) => {
    const embed = row.event_entrants as
      | { event_id: string; class_id: string | null }
      | Array<{ event_id: string; class_id: string | null }>
      | null
    const list = Array.isArray(embed) ? embed : embed ? [embed] : []
    return list.map((e) => ({ entrant_id: row.entrant_id as string, ...e }))
  })
}

/**
 * Los eventos donde el usuario tiene barcos para declarar. El banner los
 * descubre solo: Coach Data no tiene selector de evento.
 */
export async function listMyCheckinEvents(supabase: SupabaseClient): Promise<string[]> {
  const mine = await listMyAssignments(supabase)
  return Array.from(new Set(mine.map((a) => a.event_id)))
}

/**
 * Ventanas abiertas AHORA de las clases donde el usuario tiene barcos (una
 * por combinación clase × acción). Se filtra acá porque el staff ve las de
 * todas las clases. El corte por "abierta" lo hace la base contra su reloj.
 */
export async function listActiveWindows(
  supabase: SupabaseClient,
  eventId: string,
): Promise<ActiveWindow[]> {
  const [{ data, error }, mine] = await Promise.all([
    k(supabase).rpc('active_checkin_windows', { p_event_id: eventId }),
    listMyAssignments(supabase),
  ])
  if (error) throw error
  const classes = new Set(mine.filter((a) => a.event_id === eventId).map((a) => a.class_id))
  return ((data ?? []) as ActiveWindow[]).filter((w) => classes.has(w.class_id))
}

/** Los barcos asignados al usuario en una clase. */
export async function listMyBoats(
  supabase: SupabaseClient,
  eventId: string,
  classId: string,
): Promise<Boat[]> {
  const mine = (await listMyAssignments(supabase))
    .filter((a) => a.event_id === eventId && a.class_id === classId)
    .map((a) => a.entrant_id)
  if (mine.length === 0) return []

  const { data, error } = await k(supabase)
    .from('event_entrants')
    .select('id, event_id, class_id, club_id, full_name, sail_number, entrant_crew(*)')
    .eq('event_id', eventId)
    .in('id', mine)
    .order('sail_number')
  if (error) throw error

  return (data ?? []).map((row: Record<string, unknown>) => {
    const { entrant_crew, ...boat } = row as Record<string, unknown> & { entrant_crew?: CrewMember[] }
    return {
      ...(boat as unknown as Boat),
      crew: (entrant_crew ?? []).slice().sort((a, b) => a.position - b.position),
    }
  })
}

/** Estado vigente de cada barco en una ventana (el último evento de cada uno). */
export async function getWindowState(
  supabase: SupabaseClient,
  windowId: string,
): Promise<BoatCheckState[]> {
  const { data, error } = await k(supabase).rpc('checkin_window_state', { p_window_id: windowId })
  if (error) throw error
  return (data ?? []) as BoatCheckState[]
}

/**
 * Historial completo de un barco en una ventana: TODAS las modificaciones
 * y quién las envió, no solo la última. Es el mecanismo de trazabilidad
 * que justifica el producto.
 */
export async function getCheckinHistory(
  supabase: SupabaseClient,
  windowId: string,
  entrantId: string,
): Promise<CheckinHistoryEntry[]> {
  const { data, error } = await k(supabase).rpc('checkin_history', {
    p_window_id: windowId,
    p_entrant_id: entrantId,
  })
  if (error) throw error
  return (data ?? []) as CheckinHistoryEntry[]
}

/**
 * Envía la declaración completa de una ventana, en lote.
 *
 * Manda el estado de los barcos que el usuario cambió;
 * el servidor calcula el delta y registra solo los que cambiaron. Si no
 * cambió nada, no se genera ningún registro (`inserted: 0`).
 *
 * No atrapa el error a propósito: si la ventana cerró o el usuario no
 * está habilitado, tiene que fallar de forma visible. Nunca mostrar un
 * "guardado" que no ocurrió.
 */
export async function submitCheckinBatch(
  supabase: SupabaseClient,
  windowId: string,
  entries: BatchEntry[],
): Promise<{ inserted: number }> {
  const { data, error } = await k(supabase).rpc('submit_checkin_batch', {
    p_window_id: windowId,
    p_entries: entries,
  })
  if (error) throw error
  return data as { inserted: number }
}

/** Ventanas de un evento en un día dado — para la configuración del staff. */
export async function listWindowsByDay(
  supabase: SupabaseClient,
  eventId: string,
  day: string,
): Promise<CheckinWindow[]> {
  const { data, error } = await k(supabase)
    .from('checkin_windows')
    .select('*')
    .eq('event_id', eventId)
    .eq('day', day)
  if (error) throw error
  return (data ?? []) as CheckinWindow[]
}

/** Todas las ventanas de un evento, sin filtrar por día — para la pantalla de configuración del staff. */
export async function listEventWindows(supabase: SupabaseClient, eventId: string): Promise<CheckinWindow[]> {
  const { data, error } = await k(supabase)
    .from('checkin_windows')
    .select('*')
    .eq('event_id', eventId)
    .order('day', { ascending: true })
    .order('starts_at', { ascending: true })
  if (error) throw error
  return (data ?? []) as CheckinWindow[]
}

/**
 * Crea una ventana. La RLS y el trigger `enforce_checkin_window_edit` (037)
 * son quienes realmente validan — acá no se duplica esa lógica, solo se
 * deja que el error de la base (por ejemplo, "ya existe una ventana de
 * ese tipo para esa clase ese día") suba tal cual al llamador.
 */
export async function createCheckinWindow(
  supabase: SupabaseClient,
  input: NewCheckinWindow,
): Promise<CheckinWindow> {
  const { data, error } = await k(supabase).from('checkin_windows').insert(input).select().single()
  if (error) throw error
  return data as CheckinWindow
}

/**
 * Edita una ventana existente (típicamente para extender el fin de una en
 * curso). El trigger de la base rechaza tocar una ventana ya cerrada, o
 * acortarla a menos de 10 minutos desde ahora — esos errores suben tal
 * cual, no se re-validan acá.
 */
export async function updateCheckinWindow(
  supabase: SupabaseClient,
  windowId: string,
  patch: Partial<Pick<CheckinWindow, 'day' | 'starts_at' | 'ends_at'>>,
): Promise<CheckinWindow> {
  const { data, error } = await k(supabase).from('checkin_windows').update(patch).eq('id', windowId).select().single()
  if (error) throw error
  return data as CheckinWindow
}

/** Borra una ventana. El trigger de la base rechaza borrar una ya cerrada. */
export async function deleteCheckinWindow(supabase: SupabaseClient, windowId: string): Promise<void> {
  const { error } = await k(supabase).from('checkin_windows').delete().eq('id', windowId)
  if (error) throw error
}

/**
 * Todos los barcos del evento — vista de STAFF, no de declarante.
 *
 * A diferencia de `listMyBoats`, no filtra por clase: la RLS del staff
 * (036) devuelve el roster completo. Es lo que alimenta la pantalla de
 * asignación.
 */
export async function listAllBoats(supabase: SupabaseClient, eventId: string): Promise<Boat[]> {
  const { data, error } = await k(supabase)
    .from('event_entrants')
    .select('id, event_id, class_id, club_id, full_name, sail_number, entrant_crew(*)')
    .eq('event_id', eventId)
    .order('full_name')
  if (error) throw error

  return (data ?? []).map((row: Record<string, unknown>) => {
    const { entrant_crew, ...boat } = row as Record<string, unknown> & { entrant_crew?: CrewMember[] }
    return {
      ...(boat as unknown as Boat),
      crew: (entrant_crew ?? []).slice().sort((a, b) => a.position - b.position),
    }
  })
}

/**
 * Quiénes pueden quedar asignados como declarantes de este evento.
 *
 * Son los MIEMBROS del evento, o sea cuentas reales ya registradas — no las
 * filas de `event_coaches`, que son texto libre con email y no tienen
 * usuario detrás. Un entrenador cargado en el roster no aparece acá hasta
 * que acepta su invitación y se crea su perfil.
 *
 * `event_memberships` vive en el schema `kalai` y `profiles` en `public`,
 * así que son dos consultas: PostgREST no puede cruzar schemas en un embed.
 */
export async function listDeclarantCandidates(
  supabase: SupabaseClient,
  eventId: string,
): Promise<DeclarantCandidate[]> {
  const { data: memberRows, error } = await k(supabase)
    .from('event_memberships')
    .select('user_id, role')
    .eq('event_id', eventId)
  if (error) throw error

  const members = (memberRows ?? []) as Array<{ user_id: string; role: string }>

  // El fundador del evento NO tiene fila en event_memberships: esa tabla se
  // llena al aceptar una invitación (023), y quien crea el evento nunca pasa
  // por ese flujo. Sin esto, el admin que además baja al agua con sus barcos
  // no aparecería en la lista, que es justamente el caso de un club chico.
  const { data: eventRow } = await k(supabase)
    .from('events')
    .select('created_by')
    .eq('id', eventId)
    .maybeSingle()

  const founderId = (eventRow as { created_by?: string } | null)?.created_by
  if (founderId && !members.some((m) => m.user_id === founderId)) {
    members.push({ user_id: founderId, role: 'admin' })
  }

  if (members.length === 0) return []

  const { data: profileRows, error: profileError } = await supabase
    .from('profiles')
    .select('id, email, name')
    .in(
      'id',
      members.map((m) => m.user_id),
    )
  if (profileError) throw profileError

  const byId = new Map(
    ((profileRows ?? []) as Array<{ id: string; email: string; name: string | null }>).map((p) => [p.id, p]),
  )

  return members
    .map((m) => {
      const p = byId.get(m.user_id)
      return {
        user_id: m.user_id,
        // Si el perfil no es legible (RLS), al menos no se rompe la pantalla.
        email: p?.email ?? m.user_id,
        name: p?.name ?? null,
        role: m.role,
      }
    })
    .sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email))
}

/** Todas las asignaciones vigentes del evento (vista de staff). */
export async function listEventAssignments(
  supabase: SupabaseClient,
  eventId: string,
): Promise<DeclarantAssignment[]> {
  const { data, error } = await k(supabase)
    .from('entrant_declarants')
    .select('id, entrant_id, user_id, event_entrants!inner(event_id)')
    .eq('event_entrants.event_id', eventId)
  if (error) throw error
  return (data ?? []).map((row: Record<string, unknown>) => ({
    id: row.id as string,
    entrant_id: row.entrant_id as string,
    user_id: row.user_id as string,
  }))
}

/**
 * Deja la asignación de UNA persona exactamente como la dejó el staff en
 * pantalla: agrega los barcos nuevos y borra los que sacó.
 *
 * No es un RPC transaccional a propósito: `entrant_declarants` no es el log
 * append-only (ese es `checkin_events`). Acá borrar una asignación es una
 * corrección legítima y no destruye ningún registro de declaración — los
 * `checkin_events` ya emitidos por esa persona quedan intactos, con su
 * autoría.
 */
export async function setDeclarantBoats(
  supabase: SupabaseClient,
  userId: string,
  assignedBy: string,
  currentEntrantIds: string[],
  nextEntrantIds: string[],
): Promise<{ added: number; removed: number }> {
  const current = new Set(currentEntrantIds)
  const next = new Set(nextEntrantIds)

  const toAdd = [...next].filter((id) => !current.has(id))
  const toRemove = [...current].filter((id) => !next.has(id))

  if (toAdd.length > 0) {
    const { error } = await k(supabase)
      .from('entrant_declarants')
      .insert(toAdd.map((entrant_id) => ({ entrant_id, user_id: userId, assigned_by: assignedBy })))
    if (error) throw error
  }

  if (toRemove.length > 0) {
    const { error } = await k(supabase)
      .from('entrant_declarants')
      .delete()
      .eq('user_id', userId)
      .in('entrant_id', toRemove)
    if (error) throw error
  }

  return { added: toAdd.length, removed: toRemove.length }
}

/** Clases del evento, para poblar el selector al crear una ventana. */
export async function listEventClasses(supabase: SupabaseClient, eventId: string): Promise<EventClass[]> {
  const { data, error } = await k(supabase).from('event_classes').select('*').eq('event_id', eventId).order('name')
  if (error) throw error
  return (data ?? []) as EventClass[]
}

/**
 * Crea una clase a mano. Necesario porque las clases hoy solo se
 * completan por backfill desde el roster (029/035) o por el importador de
 * CSV (Fase 5, todavía sin construir) — el staff necesita poder armar el
 * cronograma de ventanas ANTES de tener el roster cargado.
 */
export async function createEventClass(supabase: SupabaseClient, eventId: string, name: string): Promise<EventClass> {
  const { data, error } = await k(supabase)
    .from('event_classes')
    .insert({ event_id: eventId, name })
    .select()
    .single()
  if (error) throw error
  return data as EventClass
}
