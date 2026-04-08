import {
  Directive,
  Input,
  ElementRef,
  NgZone,
  OnInit,
  OnDestroy,
  OnChanges,
  AfterViewInit,
  SimpleChanges,
  Output,
  EventEmitter,
  Renderer2,
} from '@angular/core';
import {
  PretextRowHeightService,
  type PretextColumnDef,
  type VisibleRange,
} from './pretext-row-height.service';

// ─── Events ──────────────────────────────────────────────────────────

export interface PretextScrollEvent {
  /** First visible row index (inclusive) */
  start: number;
  /** Last visible row index (exclusive) */
  end: number;
  /** Total scrollable height in px */
  totalHeight: number;
  /** Y-offset of the content container */
  offsetY: number;
  /** Per-row heights for the visible slice */
  rowHeights: number[];
}

// ─── Row Measurement Attribute ───────────────────────────────────────

/**
 * CSS selector for rows inside the scroll container.
 * Each matched element MUST have a `data-row-index` attribute with the
 * global row index (not the slice-local index).
 */
const ROW_SELECTOR = '[data-vs-row]';

// ─── Directive ───────────────────────────────────────────────────────

@Directive({
  selector: '[pretextVirtualScroll]',
  standalone: true,
  providers: [PretextRowHeightService],
})
export class PretextVirtualScrollDirective implements OnInit, AfterViewInit, OnDestroy, OnChanges {
  // ── Inputs ────────────────────────────────────────────────────
  @Input({ required: true }) data: Record<string, any>[] = [];
  @Input({ required: true }) columns: PretextColumnDef[] = [];
  @Input() font: string = '14px system-ui';
  @Input() lineHeight: number = 20;
  @Input() rowPadding: number = 16;
  @Input() minRowHeight: number = 32;
  @Input() rowGap: number = 0;
  @Input() scrollHeight: string = '400px';
  @Input() bufferRows: number = 5;
  /** Enable DOM measurement correction on rendered rows. Default true. */
  @Input() measureRows: boolean = true;

  // ── Outputs ───────────────────────────────────────────────────
  @Output() visibleRangeChange = new EventEmitter<PretextScrollEvent>();

  // ── Internal state ────────────────────────────────────────────
  private cellCaches: any[][] = [];
  private currentRange: VisibleRange = { start: 0, end: 0 };

  private scrollListener: (() => void) | null = null;
  private containerResizeObserver: ResizeObserver | null = null;
  private rowResizeObserver: ResizeObserver | null = null;
  private rowMutationObserver: MutationObserver | null = null;
  private spacerEl: HTMLElement | null = null;
  private contentEl: HTMLElement | null = null;
  private rafId: number = 0;
  private lastScrollTop: number = -1;
  private initialized: boolean = false;
  private observedRows: Set<Element> = new Set();

  constructor(
    private el: ElementRef<HTMLElement>,
    private zone: NgZone,
    private renderer: Renderer2,
    private heightService: PretextRowHeightService,
  ) {}

  // ── Lifecycle ─────────────────────────────────────────────────

  ngOnInit(): void {
    this.setupDOM();
    this.bindScrollListener();
    this.bindContainerResizeObserver();
  }

  ngAfterViewInit(): void {
    // setTimeout (macrotask) ensures we run after Angular's dev-mode
    // ExpressionChanged check, avoiding NG0100 errors.
    setTimeout(() => {
      this.recalculate();
      this.initialized = true;
      if (this.measureRows) {
        this.setupRowMeasurement();
      }
    }, 0);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!this.initialized) return;

    const dataChanged = changes['data'] || changes['columns'] || changes['font'];
    const layoutChanged = changes['lineHeight'] || changes['rowPadding']
                        || changes['minRowHeight'] || changes['rowGap'];

    if (dataChanged) {
      this.heightService.clearMeasurements();
      this.recalculate();
    } else if (layoutChanged) {
      this.heightService.clearMeasurements();
      this.relayout();
    }

    if (changes['scrollHeight'] && !changes['scrollHeight'].firstChange) {
      this.renderer.setStyle(this.el.nativeElement, 'height', this.scrollHeight);
    }

    if (changes['measureRows']) {
      if (this.measureRows) this.setupRowMeasurement();
      else this.teardownRowMeasurement();
    }
  }

  ngOnDestroy(): void {
    this.scrollListener?.();
    this.containerResizeObserver?.disconnect();
    this.teardownRowMeasurement();
    if (this.rafId) cancelAnimationFrame(this.rafId);
  }

  // ── Public API ────────────────────────────────────────────────

  scrollToIndex(index: number, behavior: ScrollBehavior = 'auto'): void {
    const positions = this.heightService.getPositions();
    if (index < 0 || index >= positions.tops.length) return;
    this.el.nativeElement.scrollTo({ top: positions.tops[index], behavior });
  }

  /** Force re-measurement of all visible rows on next frame */
  remeasure(): void {
    this.heightService.clearMeasurements();
    this.relayout();
  }

  // ── DOM Setup ─────────────────────────────────────────────────

  private setupDOM(): void {
    const host = this.el.nativeElement;

    this.renderer.setStyle(host, 'overflow', 'auto');
    this.renderer.setStyle(host, 'position', 'relative');
    this.renderer.setStyle(host, 'height', this.scrollHeight);

    this.spacerEl = this.renderer.createElement('div');
    this.renderer.setStyle(this.spacerEl, 'position', 'absolute');
    this.renderer.setStyle(this.spacerEl, 'top', '0');
    this.renderer.setStyle(this.spacerEl, 'left', '0');
    this.renderer.setStyle(this.spacerEl, 'width', '100%');
    this.renderer.setStyle(this.spacerEl, 'height', '0px');
    this.renderer.setStyle(this.spacerEl, 'pointer-events', 'none');
    this.renderer.appendChild(host, this.spacerEl);

    this.contentEl = this.renderer.createElement('div');
    this.renderer.setStyle(this.contentEl, 'position', 'relative');
    this.renderer.setStyle(this.contentEl, 'will-change', 'transform');

    const children = Array.from(host.childNodes).filter(n => n !== this.spacerEl);
    for (const child of children) {
      this.renderer.appendChild(this.contentEl, child);
    }
    this.renderer.appendChild(host, this.contentEl);
  }

  // ── Height Calculation Pipeline ───────────────────────────────

  /**
   * Full recalculation: prepare text + estimate heights + build positions.
   * Called when data or columns change.
   */
  private recalculate(): void {
    if (!this.data?.length || !this.columns?.length) {
      this.updateSpacer(0);
      this.emitRange({ start: 0, end: 0 });
      return;
    }

    // Phase 1: Prepare text via canvas (one-time)
    this.cellCaches = this.heightService.prepareRows(this.data, this.columns, this.font);

    // Phase 2 + 3
    this.relayout();
  }

  /**
   * Re-estimate heights + rebuild positions.
   * Called on resize or layout param changes.
   */
  private relayout(): void {
    if (!this.cellCaches.length) return;

    // Phase 2: Estimate heights (pretext + fixed + compute)
    this.heightService.estimateRowHeights(
      this.data, this.cellCaches, this.columns,
      this.lineHeight, this.rowPadding, this.minRowHeight,
    );

    // Build position index
    const positions = this.heightService.buildPositionIndex(this.rowGap);
    this.updateSpacer(positions.totalHeight);
    this.updateVisibleRange(this.el.nativeElement.scrollTop);
  }

  // ── Phase 3: DOM Row Measurement ──────────────────────────────

  /**
   * Set up MutationObserver to detect new rows, and ResizeObserver
   * to measure their actual heights.
   */
  private setupRowMeasurement(): void {
    if (!this.contentEl || typeof ResizeObserver === 'undefined') return;

    this.zone.runOutsideAngular(() => {
      // ResizeObserver: fires when a row's height changes
      this.rowResizeObserver = new ResizeObserver((entries) => {
        const measurements: { index: number; height: number }[] = [];

        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          const indexAttr = el.getAttribute('data-vs-row');
          if (indexAttr == null) continue;

          const index = parseInt(indexAttr, 10);
          if (isNaN(index)) continue;

          const height = entry.borderBoxSize?.[0]?.blockSize
            ?? entry.contentRect.height;

          if (height > 0) {
            measurements.push({ index, height });
          }
        }

        if (measurements.length > 0) {
          const changed = this.heightService.reportMeasuredHeights(measurements);
          if (changed.length > 0) {
            // Rebuild from the earliest changed row
            const earliest = Math.min(...changed);
            this.heightService.rebuildPositionsFrom(earliest);
            const positions = this.heightService.getPositions();
            this.updateSpacer(positions.totalHeight);

            // Re-emit range with corrected heights
            this.zone.run(() => this.emitRange(this.currentRange));
          }
        }
      });

      // MutationObserver: detect when rows are added/removed from DOM
      this.rowMutationObserver = new MutationObserver(() => {
        this.syncRowObservation();
      });

      this.rowMutationObserver.observe(this.contentEl!, {
        childList: true,
        subtree: true,
      });

      // Initial scan
      this.syncRowObservation();
    });
  }

  /**
   * Sync which row elements are being observed by ResizeObserver.
   */
  private syncRowObservation(): void {
    if (!this.contentEl || !this.rowResizeObserver) return;

    const currentRowEls = Array.from(this.contentEl.querySelectorAll(ROW_SELECTOR));
    const currentRows = new Set<Element>(currentRowEls);

    // Unobserve removed rows
    for (const el of this.observedRows) {
      if (!currentRows.has(el)) {
        this.rowResizeObserver.unobserve(el);
        this.observedRows.delete(el);
      }
    }

    // Observe new rows
    for (const el of currentRows) {
      if (!this.observedRows.has(el)) {
        this.rowResizeObserver.observe(el);
        this.observedRows.add(el);
      }
    }
  }

  private teardownRowMeasurement(): void {
    this.rowResizeObserver?.disconnect();
    this.rowMutationObserver?.disconnect();
    this.rowResizeObserver = null;
    this.rowMutationObserver = null;
    this.observedRows.clear();
  }

  // ── Scroll Handling ───────────────────────────────────────────

  private bindScrollListener(): void {
    this.zone.runOutsideAngular(() => {
      const handler = (event: Event) => {
        const scrollTop = (event.target as HTMLElement).scrollTop;
        if (scrollTop === this.lastScrollTop) return;
        this.lastScrollTop = scrollTop;

        if (this.rafId) cancelAnimationFrame(this.rafId);
        this.rafId = requestAnimationFrame(() => this.updateVisibleRange(scrollTop));
      };

      this.el.nativeElement.addEventListener('scroll', handler, { passive: true });
      this.scrollListener = () => this.el.nativeElement.removeEventListener('scroll', handler);
    });
  }

  private bindContainerResizeObserver(): void {
    if (typeof ResizeObserver === 'undefined') return;
    this.zone.runOutsideAngular(() => {
      this.containerResizeObserver = new ResizeObserver(() => {
        if (this.initialized) this.relayout();
      });
      this.containerResizeObserver.observe(this.el.nativeElement);
    });
  }

  // ── Rendering ─────────────────────────────────────────────────

  private updateSpacer(totalHeight: number): void {
    if (this.spacerEl) {
      this.renderer.setStyle(this.spacerEl, 'height', `${totalHeight}px`);
    }
  }

  private updateVisibleRange(scrollTop: number): void {
    const viewportHeight = this.el.nativeElement.clientHeight;
    const range = this.heightService.findVisibleRange(
      scrollTop, viewportHeight, this.bufferRows,
    );

    if (range.start !== this.currentRange.start || range.end !== this.currentRange.end) {
      this.currentRange = range;
      this.zone.run(() => this.emitRange(range));
    }

    const positions = this.heightService.getPositions();
    if (this.contentEl && range.start < positions.tops.length) {
      const offsetY = positions.tops[range.start] ?? 0;
      this.renderer.setStyle(this.contentEl, 'transform', `translate3d(0, ${offsetY}px, 0)`);
    }
  }

  private emitRange(range: VisibleRange): void {
    const positions = this.heightService.getPositions();
    this.visibleRangeChange.emit({
      start: range.start,
      end: range.end,
      totalHeight: positions.totalHeight,
      offsetY: positions.tops[range.start] ?? 0,
      rowHeights: this.heightService.getRowHeights(range.start, range.end),
    });
  }
}
