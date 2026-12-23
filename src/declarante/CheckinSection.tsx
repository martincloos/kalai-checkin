// Pantalla del declarante (Fase 2). Se renderiza arriba de todo en
// apps/mobile/app/(tabs)/index.tsx de Coach Data (decisión D3).
//
// Qué muestra: un banner por cada ventana de check-in ABIERTA ahora mismo
// que le corresponda a este usuario (una por combinación clase × acción).
// Si no hay ninguna abierta, no renderiza NADA — la pantalla principal de
// Coach Data es la de sesión y este módulo no puede robarle espacio los
// días que no hay check-in.
//
// Reglas de dominio que se respetan acá y que NO son bugs (ver CLAUDE.md
// del paquete):
//  - Un checkbox POR BARCO, aunque el barco lleve dos tripulantes.
//  - Gana el último que aprieta Guardar. Sin bloqueos ni merge ni aviso
//    al segundo usuario.
//  - Un envío sin cambios no genera ningún registro: el server calcula el
//    delta. Se mandan solo los barcos que se tocaron en esta pantalla.
//  - Quién abre y cierra la ventana lo decide la base, no el reloj del
//    teléfono. Acá no se recalcula nada: si el server no la devuelve como
//    activa, no aparece.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ActivityIndicator, Pressable, Text, View } from 'react-native'
import type { SupabaseClient } from '@supabase/supabase-js'
import { Button, Card, CheckIcon, useTheme } from 'kalai-ui'
import type { ActiveWindow, Boat, WindowKind } from '../types'
import {
  getWindowState,
  listActiveWindows,
  listMyBoats,
  listMyCheckinEvents,
  submitCheckinBatch,
} from '../queries'

export interface CheckinSectionProps {
  supabase: SupabaseClient
  /**
   * Cambiar este valor fuerza una recarga. Coach Data lo usa desde su
   * `useFocusEffect` para refrescar al volver a la pestaña: una ventana
   * puede haberse abierto o cerrado mientras el usuario estaba en otra
   * pantalla.
   */
  refreshToken?: number | string
  /**
   * Si la última vez que hubo conexión este usuario tenía barcos asignados.
   * Lo guarda el host (este paquete no tiene almacenamiento propio). Sin
   * señal no hay forma de preguntarlo, y de esto depende si el error se
   * muestra o no: ver `onDeclarantChange`.
   */
  knownDeclarant?: boolean
  /** Avisa, cada vez que la base responde, si el usuario tiene barcos asignados. */
  onDeclarantChange?: (isDeclarant: boolean) => void
}

const KIND_LABEL: Record<WindowKind, string> = {
  salida: 'Salida',
  regreso: 'Regreso',
}

/**
 * Los errores de supabase-js son objetos planos con `message`, no instancias
 * de Error: con `String(err)` salía "[object Object]".
 */
function errorText(err: unknown): string {
  const message = (err as { message?: unknown } | null)?.message
  const text = typeof message === 'string' && message ? message : typeof err === 'string' ? err : ''
  if (/network request failed|failed to fetch|network error|timed? ?out|abort/i.test(text)) {
    return 'Sin conexión. Cuando tengas señal, volvé a intentar.'
  }
  return text || 'Error desconocido. Volvé a intentar.'
}

export default function CheckinSection({
  supabase,
  refreshToken,
  knownDeclarant = false,
  onDeclarantChange,
}: CheckinSectionProps) {
  // null = la base todavía no respondió en esta apertura de la app.
  const [isDeclarant, setIsDeclarant] = useState<boolean | null>(null)
  const onDeclarantChangeRef = useRef(onDeclarantChange)
  onDeclarantChangeRef.current = onDeclarantChange
  const [windows, setWindows] = useState<ActiveWindow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setError(null)
      const eventIds = await listMyCheckinEvents(supabase)
      setIsDeclarant(eventIds.length > 0)
      onDeclarantChangeRef.current?.(eventIds.length > 0)
      if (eventIds.length === 0) {
        setWindows([])
        return
      }
      // Un usuario puede estar en más de un evento a la vez (un entrenador
      // que cubre dos campeonatos el mismo fin de semana). Se juntan las
      // ventanas abiertas de todos.
      const perEvent = await Promise.all(eventIds.map((id) => listActiveWindows(supabase, id)))
      setWindows(perEvent.flat())
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [supabase])

  useEffect(() => {
    void load()
  }, [load, refreshToken])

  // Mientras carga por primera vez no se muestra nada: un spinner arriba
  // de la pantalla principal en cada arranque molesta más de lo que informa.
  if (loading) return null

  // Un error tampoco se traga en silencio, pero solo se muestra si el
  // usuario tiene algo que ver con el check-in: si no, cualquiera que abra
  // Coach Data sin señal veía un cartel rojo de algo que no usa.
  if (error) {
    if (!(isDeclarant ?? knownDeclarant)) return null
    return (
      <Shell>
        <ErrorBanner message={error} onRetry={() => void load()} />
      </Shell>
    )
  }

  if (windows.length === 0) return null

  return (
    <Shell>
      {windows.map((w) => (
        <WindowCard key={w.id} supabase={supabase} window={w} />
      ))}
    </Shell>
  )
}

/**
 * El padding vive acá adentro y no en el contenedor del host a propósito:
 * cuando no hay ninguna ventana abierta el componente devuelve null, y un
 * View con padding en Coach Data dejaría una franja vacía arriba de la
 * pantalla de sesión todos los días que no hay check-in.
 */
function Shell({ children }: { children: ReactNode }) {
  return <View style={{ gap: 12, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 }}>{children}</View>
}

function ErrorBanner({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { colors } = useTheme()
  return (
    <Card style={{ marginBottom: 16, borderColor: colors.bad, borderWidth: 1 }}>
      <Text style={{ color: colors.bad, fontWeight: '600', marginBottom: 4 }}>
        No se pudo cargar el check-in
      </Text>
      <Text style={{ color: colors.textDim, marginBottom: 12 }}>{message}</Text>
      <Button label="Reintentar" onPress={onRetry} />
    </Card>
  )
}

/** "13:00", en la hora del teléfono. */
function hourOf(iso: string): string {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function WindowCard({ supabase, window: w }: { supabase: SupabaseClient; window: ActiveWindow }) {
  const { colors } = useTheme()
  const [boats, setBoats] = useState<Boat[] | null>(null)
  const [checked, setChecked] = useState<Record<string, boolean>>({})
  // Lo que había en la base al cargar: al guardar se manda solo lo que cambió.
  const [saved, setSaved] = useState<Record<string, boolean>>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setError(null)
      const [myBoats, state] = await Promise.all([
        listMyBoats(supabase, w.event_id, w.class_id),
        getWindowState(supabase, w.id),
      ])
      const byId: Record<string, boolean> = {}
      for (const b of myBoats) byId[b.id] = false
      // El estado vigente puede incluir barcos de otros declarantes de la
      // misma clase; solo interesan los propios.
      for (const s of state) {
        if (s.entrant_id in byId) byId[s.entrant_id] = s.checked
      }
      setBoats(myBoats)
      setChecked(byId)
      setSaved(byId)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [supabase, w.event_id, w.class_id, w.id])

  useEffect(() => {
    void load()
  }, [load])

  const save = useCallback(async () => {
    if (!boats) return
    setSaving(true)
    setNotice(null)
    setError(null)
    try {
      // Se mandan SOLO los barcos que esta persona tocó. Con dos entrenadores
      // repartiéndose los chicos, mandar todos haría que el segundo en guardar
      // desmarcara lo del primero con su pantalla vieja.
      const entries = boats
        .filter((b) => !!checked[b.id] !== !!saved[b.id])
        .map((b) => ({ entrant_id: b.id, checked: !!checked[b.id] }))
      const { inserted } = await submitCheckinBatch(supabase, w.id, entries)
      setNotice(
        inserted === 0
          ? 'Sin cambios para registrar'
          : `${inserted} ${inserted === 1 ? 'cambio registrado' : 'cambios registrados'}`,
      )
      // Se recarga desde la base en vez de confiar en el estado local: si
      // otro declarante tocó los mismos barcos, esto lo trae.
      await load()
    } catch (err) {
      // Si la ventana cerró justo o el usuario perdió el permiso, tiene que
      // verse. Nunca mostrar un "guardado" que no ocurrió.
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }, [boats, checked, saved, supabase, w.id, load])

  const total = boats?.length ?? 0
  const marked = boats ? boats.filter((b) => checked[b.id]).length : 0

  return (
    <Card>
      <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 12 }}>
        <View style={{ flex: 1 }}>
          <Text style={{ color: colors.text, fontSize: 17, fontWeight: '700' }}>
            {KIND_LABEL[w.kind]} — {w.class_name}
          </Text>
          <Text style={{ color: colors.textDim, fontSize: 13, marginTop: 2 }}>
            {total === 0
              ? 'No tenés barcos en esta clase'
              : `${marked} de ${total} ${total === 1 ? 'barco' : 'barcos'}`}
            {` · cierra ${hourOf(w.ends_at)}`}
          </Text>
        </View>
        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 4,
            borderRadius: 999,
            backgroundColor: colors.accentA,
          }}
        >
          <Text style={{ color: colors.onAccentA, fontSize: 12, fontWeight: '700' }}>Abierta</Text>
        </View>
      </View>

      {loading ? (
        <ActivityIndicator color={colors.accentA} />
      ) : (
        <>
          {(boats ?? []).map((b) => (
            <BoatRow
              key={b.id}
              boat={b}
              checked={!!checked[b.id]}
              disabled={saving}
              onToggle={() => setChecked((prev) => ({ ...prev, [b.id]: !prev[b.id] }))}
            />
          ))}

          {error ? (
            <Text style={{ color: colors.bad, marginTop: 10 }}>{error}</Text>
          ) : notice ? (
            <Text style={{ color: colors.textDim, marginTop: 10 }}>{notice}</Text>
          ) : null}

          {total > 0 ? (
            <View style={{ marginTop: 12 }}>
              <Button label="Guardar" variant="primary" accent="A" block loading={saving} onPress={save} />
            </View>
          ) : null}
        </>
      )}
    </Card>
  )
}

/**
 * Una fila = UN BARCO, con un solo checkbox, aunque lleve dos tripulantes.
 * La tripulación se lista como texto secundario para que el declarante
 * identifique el barco, no para tildarla por separado.
 */
function BoatRow({
  boat,
  checked,
  disabled,
  onToggle,
}: {
  boat: Boat
  checked: boolean
  disabled: boolean
  onToggle: () => void
}) {
  const { colors } = useTheme()
  const crewNames = (boat.crew ?? [])
    .filter((c) => c.full_name && c.full_name !== boat.full_name)
    .map((c) => c.full_name)

  return (
    <Pressable
      onPress={onToggle}
      disabled={disabled}
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled }}
      accessibilityLabel={boat.sail_number ? `${boat.sail_number} ${boat.full_name}` : boat.full_name}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 12,
        borderTopWidth: 1,
        borderTopColor: colors.line,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <View
        style={{
          width: 26,
          height: 26,
          borderRadius: 8,
          marginRight: 12,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: checked ? colors.accentA : 'transparent',
          borderWidth: checked ? 0 : 1,
          borderColor: colors.line,
        }}
      >
        {checked ? <CheckIcon size={18} color={colors.onAccentA} /> : null}
      </View>

      <View style={{ flex: 1 }}>
        <Text style={{ color: colors.text, fontSize: 15, fontWeight: '600' }}>
          {boat.sail_number ? `${boat.sail_number} · ` : ''}
          {boat.full_name}
        </Text>
        {crewNames.length > 0 ? (
          <Text style={{ color: colors.textDim, fontSize: 13, marginTop: 2 }}>
            con {crewNames.join(', ')}
          </Text>
        ) : null}
      </View>
    </Pressable>
  )
}
