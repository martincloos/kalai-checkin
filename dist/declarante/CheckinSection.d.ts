import type { SupabaseClient } from '@supabase/supabase-js';
export interface CheckinSectionProps {
    supabase: SupabaseClient;
    /**
     * Cambiar este valor fuerza una recarga. Coach Data lo usa desde su
     * `useFocusEffect` para refrescar al volver a la pestaña: una ventana
     * puede haberse abierto o cerrado mientras el usuario estaba en otra
     * pantalla.
     */
    refreshToken?: number | string;
    /**
     * Si la última vez que hubo conexión este usuario tenía barcos asignados.
     * Lo guarda el host (este paquete no tiene almacenamiento propio). Sin
     * señal no hay forma de preguntarlo, y de esto depende si el error se
     * muestra o no: ver `onDeclarantChange`.
     */
    knownDeclarant?: boolean;
    /** Avisa, cada vez que la base responde, si el usuario tiene barcos asignados. */
    onDeclarantChange?: (isDeclarant: boolean) => void;
}
export default function CheckinSection({ supabase, refreshToken, knownDeclarant, onDeclarantChange, }: CheckinSectionProps): import("react").JSX.Element | null;
