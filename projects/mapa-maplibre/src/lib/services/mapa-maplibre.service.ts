import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map, catchError, shareReplay, throwError } from 'rxjs';
import { EventEmitter, Output } from '@angular/core';
import { API_BASE_URL } from 'taxon-shared';

/* ============ Tipos para Eps/Scr ============ */
export type RelationQuery = {
  id_source: number;   // siempre 1
  q: string;           // "nivel = a, b; otro_nivel = c"
  offset: number;      // siempre 0
  limit: number;       // siempre 100000
};

export type EpsScrPayload = {
  grid_id: number;
  min_occ: number;     // siempre 5 (o el que definas)
  target: RelationQuery[];
  covars: RelationQuery[];
};

export type EpsScrCell = {
  cell: number | string;     // id de celda (string si tu promoteId es string)
  total_epsilon: number;     // puedes ignorarlo en el mapa si no lo usas
  total_score: number;       // usar para pintar
};

/** Fila de relación para la tabla */
export type EpsScrRelRow = {
  id_target: number;
  id_covars: number;
  metadata_target?: { especie?: string; species?: string };
  metadata_covars?: { especie?: string; species?: string };
  n: number;
  ni: number;
  nj: number;
  num_nij: number;
  epsilon: number;
  score: number;
};

export type EpsScrResponse = {
  EpsScrCell?: EpsScrCell[];
  /** El backend a veces entrega con 'l' o con 'p' */
  EpsScrRel?: EpsScrRelRow[];
  EpsScrpRel?: EpsScrRelRow[];
  uuid?: string;
  scoreDeciles?: any[];
};

/** Resultado ya normalizado para usar en Mapa + Tabla */
export type EpsScrUnified = {
  cells: EpsScrCell[];   // para el mapa (feature-state: score)
  rel: EpsScrRelRow[];   // para la tabla (EpsScrRel/EpsScrpRel)
  uuid: string | null;   // para histogramas (getFrequencyByRange/getEpsScrByCell)
  scoreDeciles: any[];   // para el panel de Distribuciones
};

/* ============ Servicio ============ */
const GEOJSON_CACHE = new Map<number, Observable<any>>();
const GEOJSON_CACHE_MAX = 2;

@Injectable({ providedIn: 'root' })
export class MapaMaplibreService {
  private apiBaseUrl = inject(API_BASE_URL);

  private readonly geojsonUrl   = `${this.apiBaseUrl}/mdf/getGeoJsonbyGridid`;
  private readonly epsScrUrl    = `${this.apiBaseUrl}/mdf/getEpsScrRelation`;

  /** Opcional: si quieres emitir desde el service (no es obligatorio) */
  @Output() epsScrRelReady = new EventEmitter<EpsScrRelRow[]>();

  constructor(private http: HttpClient) {}

  /** Caché de las últimas mallas: el mapa del target y el de resultados piden
   *  la misma (AGEB pesa decenas de MB y tarda ~12 s). El GeoJSON no se
   *  modifica después (los valores van en feature-state), así que se comparte. */
  // Va a nivel de módulo: cada <lib-mapa-maplibre> crea su propia instancia del
  // servicio (providers del componente), así que un campo de instancia no se compartía.
  private readonly geojsonCache = GEOJSON_CACHE;

  getGeojson(grid_id: number): Observable<any> {
    const hit = this.geojsonCache.get(grid_id);
    if (hit) {
      this.geojsonCache.delete(grid_id);
      this.geojsonCache.set(grid_id, hit);
      return hit;
    }
    const req$ = this.http.post<any>(
      this.geojsonUrl,
      { grid_id },
      { headers: { 'Content-Type': 'application/json' } }
    ).pipe(
      catchError(err => {
        this.geojsonCache.delete(grid_id);
        return throwError(() => err);
      }),
      shareReplay({ bufferSize: 1, refCount: false })
    );
    this.geojsonCache.set(grid_id, req$);
    while (this.geojsonCache.size > GEOJSON_CACHE_MAX) {
      this.geojsonCache.delete(this.geojsonCache.keys().next().value as number);
    }
    return req$;
  }

  /** Método original (lo conservo por compatibilidad) */
  getEpsScrRelation(payload: EpsScrPayload): Observable<EpsScrResponse> {
    return this.http.post<EpsScrResponse>(
      this.epsScrUrl,
      payload,
      { headers: { 'Content-Type': 'application/json' } }
    );
  }

  /**
   * NUEVO: Llama al backend y devuelve un objeto unificado:
   * - cells: EpsScrCell[]  -> para pintar el mapa (total_score)
   * - rel:   EpsScrRelRow[]-> para llenar la tabla
   * Además normaliza EpsScrRel vs EpsScrpRel.
   */
  getEpsScrRelationUnified(payload: EpsScrPayload): Observable<EpsScrUnified> {
    return this.http.post<EpsScrResponse>(
      this.epsScrUrl,
      payload,
      { headers: { 'Content-Type': 'application/json' } }
    ).pipe(
      map((resp) => {
        const cells = Array.isArray(resp?.EpsScrCell) ? resp!.EpsScrCell! : [];
        const rel = Array.isArray(resp?.EpsScrRel)
          ? resp!.EpsScrRel!
          : Array.isArray(resp?.EpsScrpRel)
          ? resp!.EpsScrpRel!
          : [];
        const uuid = resp?.uuid ?? null;
        const scoreDeciles = Array.isArray(resp?.scoreDeciles) ? resp!.scoreDeciles! : [];

        // (Opcional) emitir para quien se suscriba al service:
        this.epsScrRelReady.emit(rel);

        return { cells, rel, uuid, scoreDeciles };
      })
    );
  }
}
