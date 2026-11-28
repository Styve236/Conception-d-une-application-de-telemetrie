// Graphiques (chart.js) partagés entre le lecteur et le tableau de bord.
// chart.js attend des points {x, y} ; nos séries internes sont en {t, value}
// (t = secondes depuis le début de session) → conversion via toXY.
import Chart from 'chart.js/auto';
import type { ChartPoint } from './types.js';

/** Convertit une série interne {t, value} en points chart.js {x, y}. */
export function toXY(points: ChartPoint[]): { x: number; y: number }[] {
  return points.map((p) => ({ x: p.t, y: p.value }));
}

export interface LineChart {
  chart: Chart;
  push(points: ChartPoint[], extraPoints?: ChartPoint[]): void;
}

const baseOptions = {
  animation: false as const,
  responsive: true as const,
  scales: {
    x: { type: 'linear' as const, title: { display: true as const, text: 'temps (s)' }, grid: { color: '#1e293b' } },
    y: { grid: { color: '#1e293b' } },
  },
  plugins: { legend: { labels: { boxWidth: 12 } } },
};

/** Graphique débit : débit joué (paliers) + débit réseau mesuré. */
export function createBitrateChart(canvas: HTMLCanvasElement, ladderKbps: number[] = []): LineChart {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D indisponible');
  const chart = new Chart(ctx, {
    type: 'line',
    data: {
      datasets: [
        {
          label: 'débit joué (kbps)',
          data: [],
          stepped: true,
          borderColor: '#38bdf8',
          backgroundColor: 'rgba(56,189,248,0.15)',
          borderWidth: 2,
          pointRadius: 0,
        },
        {
          label: 'débit réseau (kbps)',
          data: [],
          borderColor: '#fbbf24',
          borderWidth: 1.5,
          pointRadius: 0,
        },
        ...ladderKbps.map((kbps) => ({
          label: `${kbps}k`,
          data: [{ x: 0, y: kbps }, { x: 1, y: kbps }],
          borderColor: 'rgba(71,85,105,0.5)',
          borderDash: [4, 4],
          borderWidth: 1,
          pointRadius: 0,
        })),
      ],
    },
    options: {
      ...baseOptions,
      scales: {
        ...baseOptions.scales,
        y: { ...baseOptions.scales.y, title: { display: true as const, text: 'kbps' } },
      },
    },
  });

  return {
    chart,
    push(played: ChartPoint[], throughput: ChartPoint[] = []) {
      chart.data.datasets[0].data = toXY(played);
      chart.data.datasets[1].data = toXY(throughput);
      chart.update('none');
    },
  };
}

/** Graphique buffer : niveau de buffer + événements de rebuffering (points rouges). */
export function createBufferChart(canvas: HTMLCanvasElement, target: number): LineChart & { pushRebuffers(points: ChartPoint[]): void } {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D indisponible');
  const chart = new Chart(ctx, {
    type: 'line',
    data: {
      datasets: [
        {
          label: 'buffer (s)',
          data: [],
          borderColor: '#4ade80',
          backgroundColor: 'rgba(74,222,128,0.12)',
          fill: true,
          borderWidth: 2,
          pointRadius: 0,
        },
        {
          label: `objectif (${target}s)`,
          data: [],
          borderColor: 'rgba(71,85,105,0.6)',
          borderDash: [4, 4],
          borderWidth: 1,
          pointRadius: 0,
        },
        {
          label: 'rebuffering',
          data: [],
          showLine: false,
          pointRadius: 4,
          pointStyle: 'crossRot',
          borderColor: '#f87171',
        },
      ],
    },
    options: {
      ...baseOptions,
      scales: {
        ...baseOptions.scales,
        y: { ...baseOptions.scales.y, beginAtZero: true as const, title: { display: true as const, text: 'secondes' } },
      },
    },
  });

  return {
    chart,
    push(buffer: ChartPoint[], targetLine: ChartPoint[] = []) {
      (chart.data.datasets[0].data as unknown[]) = toXY(buffer);
      if (targetLine.length) (chart.data.datasets[1].data as unknown[]) = toXY(targetLine);
      chart.update('none');
    },
    pushRebuffers(points: ChartPoint[]) {
      (chart.data.datasets[2].data as unknown[]) = toXY(points);
      chart.update('none');
    },
  };
}

/** Trace une constante horizontale (objectif). */
export function flatLine(from: number, to: number, value: number): ChartPoint[] {
  return [{ t: from, value }, { t: to, value }];
}
