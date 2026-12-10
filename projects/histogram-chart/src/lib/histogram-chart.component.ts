import {
  Component, ViewChild, ElementRef, Input, Output, EventEmitter,
  OnChanges, SimpleChanges, AfterViewInit, DestroyRef, inject, NgZone, HostListener
} from '@angular/core';

import Chart from 'chart.js/auto';
import type { ChartConfiguration } from 'chart.js';
import { CommonModule } from '@angular/common';
import { I18nService, TranslatePipe } from 'taxon-shared';
import { HISTOGRAM_I18N } from './histogram-chart.i18n';

import {
  HistogramEndpoint,
  HistogramMetric,
  HistogramChartService,
  FrequencyResponse
} from './services/histogram-chart.service';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

@Component({
  selector: 'ui-histogram-chart',
  standalone: true,
  imports: [CommonModule, TranslatePipe],
  templateUrl: './histogram-chart.component.html',
  styleUrls: ['./histogram-chart.component.scss']
})
export class HistogramChartComponent implements AfterViewInit, OnChanges {

  @Input() endpoint: HistogramEndpoint = 'frequency';
  @Input() metric: HistogramMetric = 'epsilon';   // 'epsilon' | 'score'
  @Input() uuid?: string;                         // viene de getEpsScrRelation
  @Input() numBuckets = 10;                       // default 10
  @Input() title = 'Histograma';
  @Input() xLabel = 'Rango';
  @Input() yLabel = 'Frecuencia';
  @Input() precision = 2;
  @Input() height = 260;

  /**
   * NUEVO: modo de datos personalizados (ej. deciles promedio score)
   * Si useCustomData = true, NO llama al API y solo dibuja lo que venga en customData.
   */
  @Input() useCustomData = false;
  @Input() customData: { label: string; value: number }[] | null = null;

  /**
   * Serie opcional dibujada como LÍNEA sobre las barras (modo customData), con
   * su propio eje a la derecha (0..lineMax). Ej.: recall (%) por decil encima
   * del score promedio por decil, como la gráfica "Score decil" de la v1.
   * Un valor por barra, en el mismo orden; null = sin punto.
   */
  @Input() lineData: Array<number | null> | null = null;
  @Input() lineLabel = 'Recall';
  @Input() lineAxisLabel = 'Recall (%)';
  @Input() lineMax = 100;
  /** Líneas extra del tooltip de cada punto de la línea (p. ej. VP, FN, nulos). */
  @Input() lineTooltip: Array<string[] | null> | null = null;

  /** Cuadro informativo (botón ⓘ arriba a la derecha), como en la versión estable. */
  @Input() info: string | null = null;
  @Input() infoTitle: string | null = null;

  /** Popover del ⓘ con posición FIJA en pantalla, recortada al viewport. */
  infoPop: { top: number; left: number; above: boolean; pinned: boolean } | null = null;
  private readonly POP_WIDTH = 280;

  private placeInfo(ev: Event, pinned: boolean) {
    const r = ((ev.currentTarget ?? ev.target) as HTMLElement).getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const left = Math.min(Math.max(r.left + r.width / 2 - this.POP_WIDTH / 2, 8), vw - this.POP_WIDTH - 8);
    const above = r.bottom + 160 > vh && r.top > 160;
    this.infoPop = { left, top: above ? r.top - 6 : r.bottom + 6, above, pinned };
  }
  showInfo(ev: Event) { if (!this.infoPop?.pinned) this.placeInfo(ev, false); }
  hideInfo() { if (this.infoPop && !this.infoPop.pinned) this.infoPop = null; }
  toggleInfo(ev: Event) {
    ev.stopPropagation();
    if (this.infoPop?.pinned) { this.infoPop = null; return; }
    this.placeInfo(ev, true);
  }
  @HostListener('window:scroll')
  @HostListener('window:resize')
  closeInfo() { this.infoPop = null; }

  /**
   * Clic en una barra. min/max son los límites del rango cuando el histograma
   * viene del API; en modo customData valen NaN (el padre conoce sus barras
   * por index). Solo si alguien se suscribe, las barras muestran cursor de mano.
   */
  @Output() barSelected = new EventEmitter<{ index: number; min: number; max: number; label: string }>();

  @ViewChild('canvas', { static: true }) canvasRef!: ElementRef<HTMLCanvasElement>;

  private chart?: Chart;
  private destroyRef = inject(DestroyRef);

  // reservado por si quieres mostrar estado
  private hasData = false;

  constructor(private api: HistogramChartService, private ngZone: NgZone) {
    inject(I18nService).register(HISTOGRAM_I18N);
    // Al destruir el componente (p. ej. el *ngIf de Resultados al correr otro
    // análisis) hay que destruir la gráfica: si no, Chart.js conserva sus
    // listeners de resize sobre un canvas ya fuera del DOM y truena con
    // "Cannot read properties of null (reading 'ownerDocument')".
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.destroyChart();
    });
  }

  private destroyed = false;

  private destroyChart() {
    if (!this.chart) return;
    // 🔒 destroy() también debe correr fuera de la zona — ver comentario en draw().
    const chart = this.chart;
    this.chart = undefined;
    this.ngZone.runOutsideAngular(() => chart.destroy());
  }

  // ================== Ciclo de vida ==================

  /** true tras ngAfterViewInit: antes, el primer ngOnChanges no dibuja (lo hace
   *  ngAfterViewInit). Si no, cada histograma se cargaba y dibujaba dos veces, y la
   *  actualización pendiente del primer Chart (ya destruido) tronaba con
   *  "Cannot read properties of null (reading 'ownerDocument')". */
  private viewReady = false;

  ngAfterViewInit() {
    this.viewReady = true;
    console.log('[Histogram] ngAfterViewInit, useCustomData=', this.useCustomData, 'customData=', this.customData);

    if (this.useCustomData && this.customData?.length) {
      this.drawFromCustomData();
    } else {
      this.tryLoad();
    }
  }

  ngOnChanges(ch: SimpleChanges) {
    if (!this.viewReady) return;
    // Si estamos en modo customData, damos prioridad a ese flujo
    if (
      this.useCustomData &&
      (('customData' in ch) || ('useCustomData' in ch) || ('lineData' in ch) || ('lineTooltip' in ch)) &&
      this.canvasRef?.nativeElement
    ) {
      console.log('[Histogram] ngOnChanges → drawFromCustomData', this.customData);
      this.drawFromCustomData();
      return;
    }

    // Modo normal: carga desde API cuando cambian estos inputs
    if (('uuid' in ch || 'numBuckets' in ch || 'metric' in ch || 'endpoint' in ch) &&
        this.canvasRef?.nativeElement) {
      this.tryLoad();
    }
  }

  /** Público: refrescar manualmente */
  refresh() {
    if (this.useCustomData) {
      this.drawFromCustomData();
    } else {
      this.tryLoad();
    }
  }

  // ================== Lógica de carga ==================

  /**
   * Modo normal: consulta al API.
   */
  private tryLoad() {
    if (this.useCustomData) {
      // En modo customData, no llamamos al backend
      return;
    }
    if (!this.uuid) return;

    this.api.fetch(this.endpoint, { uuid: this.uuid, num_buckets: this.numBuckets })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (resp: FrequencyResponse) => {
          console.debug('[Histogram] endpoint:', this.endpoint, 'metric:', this.metric, 'resp:', resp);
          const out = this.transformResponse(resp);

          if (!out || out.labels.length === 0 || out.freqPerc.every(v => v === 0)) {
            console.warn('[Histogram] sin datos visibles (labels vacíos o todo en 0).');
            this.draw([], [], [], true, true);
            return;
          }
          this.draw(out.labels, out.freqPerc, out.ranges, true, true);
        },
        error: (err) => {
          console.error('[Histogram] error:', err);
          this.draw([], [], [], true, true);
        }
      });
  }

  /**
   * NUEVO: modo custom data (ej. deciles promedio score).
   */
  private drawFromCustomData() {
    console.log('[Histogram] drawFromCustomData(), customData=', this.customData);

    if (!this.customData || !this.customData.length) {
      console.warn('[Histogram] customData vacío');
      this.draw([], [], [], false, false);
      return;
    }

    const labels = this.customData.map(d => d.label);
    const values = this.customData.map(d => d.value);

    // Para customData asumimos:
    // - Valores absolutos (no %)
    // - Sin rangos (no es un histograma de cuantiles, sino de categorías)
    this.draw(labels, values, [], false, false);
  }

  private transformResponse(resp: FrequencyResponse) {
    const metric = this.metric;

    const buckets = (resp?.[metric] ?? []) as { key: number; value: number }[];
    // acepta epsilon_quatiles | epsilon_quantiles (y lo mismo para score)
    const quantilesRaw =
      (resp as any)?.[`${metric}_quatiles`] ??
      (resp as any)?.[`${metric}_quantiles`] ??
      [];

    let quantiles = Array.isArray(quantilesRaw) ? quantilesRaw as number[] : [];

    // El backend usa d3.scaleQuantile().domain([min, max]) y regresa solo los
    // numBuckets-1 cortes interiores (sin min ni max). Con dominio de 2 puntos los
    // buckets son de ancho igual, así que se reconstruyen los bordes extremos.
    // Sin esto salían numBuckets-2 etiquetas, las barras corridas una posición y
    // se perdían los dos últimos buckets.
    if (quantiles.length >= 2 && quantiles.length === Number(this.numBuckets) - 1) {
      const first = quantiles[0];
      const last = quantiles[quantiles.length - 1];
      const width = (last - first) / (quantiles.length - 1);
      quantiles = [first - width, ...quantiles, last + width];
    }

    if (!Array.isArray(buckets) || !Array.isArray(quantiles) || quantiles.length < 2) {
      console.warn('[Histogram] datos insuficientes', { metric, buckets, quantiles });
      return null;
    }

    const total = buckets.reduce((acc, b) => acc + (b?.value ?? 0), 0);

    // Etiquetas por rango
    const ranges: Array<{ min: number; max: number }> = [];
    const labels: string[] = [];
    for (let i = 0; i < quantiles.length - 1; i++) {
      const min = quantiles[i];
      const max = quantiles[i + 1];
      ranges.push({ min, max });
      labels.push(`${this.f(min)} – ${this.f(max)}`);
    }

    // Construir data alineada por key 1..numBuckets
    const dataRaw: number[] = [];
    for (let i = 1; i <= this.numBuckets; i++) {
      const hit = buckets.find(b => b.key === i);
      const v = hit?.value ?? 0;
      // Aquí sí queremos % (modo original del histograma)
      dataRaw.push(total > 0 ? +((v / total) * 100).toFixed(2) : v);
    }

    // Asegurar que labels y data tengan el mismo largo
    const n = Math.min(labels.length, dataRaw.length);
    return {
      labels: labels.slice(0, n),
      freqPerc: dataRaw.slice(0, n),
      ranges: ranges.slice(0, n)
    };
  }

  private f(n: number | null | undefined): string {
    if (n === null || n === undefined || Number.isNaN(n as any)) return '—';
    const num = Number(n);
    // Evita -0.00 y redondea con el @Input() precision
    return Math.abs(num) < 1e-12 ? '0' : num.toFixed(this.precision);
  }

  /**
   * draw: ahora soporta tanto % como valores absolutos y opcionalmente rangos.
   */
  private draw(
    labels: string[],
    values: number[],
    ranges: Array<{ min: number; max: number }>,
    showPercent = true,
    showRanges = true
  ) {
    console.log('[Histogram] draw() labels=', labels, 'values=', values);

    // Destruye chart previo si existe (fuera de la zona — ver comentario más
    // abajo sobre por qué TODO el ciclo de vida de Chart.js se aísla).
    this.destroyChart();

    // Aseguramos que el canvas exista, siga en el DOM y tenga contexto 2D.
    // Un canvas desconectado (componente ya destruido o aún no insertado) hace
    // que Chart.js truene al medir su contenedor (ownerDocument null).
    const canvas = this.canvasRef?.nativeElement;
    if (this.destroyed || !canvas || !canvas.isConnected) {
      return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      console.error('[Histogram] no se pudo obtener context 2D del canvas');
      return;
    }

    const maxVal = Math.max(...values, 0);

    // Para el eje Y:
    // - Modo normal (porcentaje): como antes.
    // - Modo customData (deciles, showPercent=false):
    //   ponemos max = maxVal * 1.1 para que la barra más alta casi llene el gráfico.
    const isCustom = !showPercent;
    const yMax = isCustom
      ? (maxVal > 0 ? maxVal * 1.1 : 1)   // ej. 0.59 → 0.649, 0.04 → 0.044
      : Math.max(10, Math.ceil(maxVal / 5) * 5);

    const line = isCustom && Array.isArray(this.lineData) && this.lineData.some(v => v !== null && v !== undefined)
      ? this.lineData.slice(0, labels.length)
      : null;

    const datasets: any[] = [{
      label: this.yLabel,
      data: values,
      borderRadius: 6,
      backgroundColor: 'rgba(33,150,243,0.8)',
      order: 1,
    }];
    if (line) {
      datasets.push({
        type: 'line',
        label: this.lineLabel,
        data: line,
        yAxisID: 'y1',
        borderColor: '#d84315',
        backgroundColor: '#d84315',
        pointRadius: 4,
        pointHoverRadius: 6,
        tension: 0.2,
        spanGaps: true,
        order: 0,
      });
    }

    const config: ChartConfiguration<'bar'> = {
      type: 'bar',
      data: {
        labels,
        datasets
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        resizeDelay: 150,
        animation: { duration: 0 },
        // El clic se recibe fuera de la zona (ver comentario al construir el
        // chart) y solo se reentra con ngZone.run() cuando hay que emitir.
        onClick: (_evt, elements) => {
          if (!this.barSelected.observed) return;
          const bar = elements.find(el => el.datasetIndex === 0);
          if (!bar) return;
          const idx = bar.index;
          const r = ranges[idx];
          this.ngZone.run(() => this.barSelected.emit({
            index: idx,
            min: r ? r.min : NaN,
            max: r ? r.max : NaN,
            label: labels[idx] ?? '',
          }));
        },
        onHover: (evt, elements) => {
          const target = evt.native?.target as HTMLElement | undefined;
          if (!target) return;
          target.style.cursor = this.barSelected.observed && elements.some(el => el.datasetIndex === 0) ? 'pointer' : 'default';
        },
        plugins: {
          legend: { display: !!line },
          title: { display: true, text: this.title },
          tooltip: {
            callbacks: {
              label: ctxTooltip => {
                if ((ctxTooltip.dataset as any).yAxisID === 'y1') {
                  const v = ctxTooltip.raw as number | null;
                  const main = v === null || v === undefined ? ` ${this.lineLabel}: —` : ` ${this.lineLabel}: ${this.f(v)}%`;
                  const extra = this.lineTooltip?.[ctxTooltip.dataIndex];
                  return extra?.length ? [main, ...extra.map(l => ` ${l}`)] : main;
                }
                const idx = ctxTooltip.dataIndex;
                const val = values[idx];
                let text = ` ${val}`;

                if (showPercent) {
                  text += '%';
                }
                if (showRanges && ranges[idx]) {
                  const r = ranges[idx];
                  text += `  |  [${this.f(r.min)} , ${this.f(r.max)}]`;
                }
                return text;
              },
              title: items => items?.[0]?.label ?? ''
            }
          }
        },
        scales: labels.length ? {
          x: {
            title: { display: !!this.xLabel, text: this.xLabel },
            ticks: { maxRotation: 0, autoSkip: true }
          },
          y: {
            title: { display: !!this.yLabel, text: this.yLabel },
            beginAtZero: true,
            ticks: {
              callback: (val) => this.f(val as number)
            },
            max: yMax    // 👈 aquí la magia: para deciles, max ≈ valor máximo de tus datos
          },
          ...(line ? {
            y1: {
              position: 'right' as const,
              min: 0,
              max: this.lineMax,
              title: { display: !!this.lineAxisLabel, text: this.lineAxisLabel },
              grid: { drawOnChartArea: false },
              ticks: { callback: (val: any) => `${val}%` }
            }
          } : {})
        } : {}
      }
    };

    // 🔒 Chart.js agenda su propio ciclo interno (ResizeObserver sobre el
    // contenedor del canvas, más requestAnimationFrame para el primer
    // render/resize) que sigue vivo mientras el chart exista — no es un
    // evento puntual. Igual que con maplibregl.Map (ver comentario en
    // mapa-maplibre.component.ts), si el chart se construye DENTRO de la
    // zona de Angular, cada tick de ese ciclo interno reentra a la zona y
    // dispara un ciclo COMPLETO de change detection sobre toda la app — sin
    // relación con ningún cambio real. Confirmado en vivo: con este
    // histograma (customData, 10 barras) siendo el único elemento nuevo del
    // árbol, el tab quedó pegado al ~100% CPU de forma sostenida (20+ min)
    // justo después de construirlo; quitándolo, el freeze desaparecía por
    // completo. Lo único que se reentra con ngZone.run() es la emisión de
    // barSelected en onClick (un evento puntual del usuario).
    this.ngZone.runOutsideAngular(() => {
      this.chart = new Chart(ctx, config);

      if (!labels.length) {
        const c2d = canvas.getContext('2d')!;
        c2d.save();
        c2d.font = '14px system-ui, -apple-system, Segoe UI, Roboto';
        c2d.fillStyle = '#6b7280';
        c2d.textAlign = 'center';
        c2d.fillText('Sin datos', canvas.width / 2, canvas.height / 2);
        c2d.restore();
      }
    });
  }


}
