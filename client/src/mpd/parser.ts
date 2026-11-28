// ============================================================================
// Parseur MPD (MPEG-DASH, ISO/IEC 23009-1 §5) — écrit à la main, sans dépendance.
// Gère : MPD/Period/AdaptationSet/Representation, SegmentTemplate
// ($RepresentationID$, $Number$, $Number%05d$), SegmentTimeline (S@t/d/r),
// et le calcul de segments depuis @duration quand il n'y a pas de timeline.
// ============================================================================
import type { MpdInfo, Representation, SegmentTiming, TrackKind } from '../types.js';

/** Parse une durée ISO 8601 (ex. "PT2M0S", "PT120.5S") en secondes. */
export function parseIsoDuration(value: string): number {
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value.trim());
  if (!m) return 0;
  const [, y, mo, d, h, mi, s] = m;
  return (
    Number(y ?? 0) * 31_536_000 + Number(mo ?? 0) * 2_592_000 + Number(d ?? 0) * 86_400 +
    Number(h ?? 0) * 3600 + Number(mi ?? 0) * 60 + Number(s ?? 0)
  );
}

/** Développe un modèle d'URL de segment : $RepresentationID$, $Number$, $Number%0Nd$. */
function expandTemplate(template: string, repId: string, number: number): string {
  return template
    .replace(/\$RepresentationID\$/g, repId)
    .replace(/\$Number%0(\d+)d\$/g, (_all, width: string) => String(number).padStart(Number(width), '0'))
    .replace(/\$Number\$/g, String(number));
}

/** Résout une URL relative au MPD (RFC 3986 / URL living standard). */
function absolutize(relative: string, mpdUrl: string): string {
  return new URL(relative, mpdUrl).href;
}

/** Extrait les segments d'un SegmentTemplate (timeline ou durée fixe). */
function extractSegments(
  templateEl: Element,
  timescale: number,
  periodDuration: number,
): { segments: SegmentTiming[]; segmentDuration: number } {
  const startNumber = Number(templateEl.getAttribute('startNumber') ?? 1);
  const timelineEl = templateEl.querySelector('SegmentTimeline');
  const segments: SegmentTiming[] = [];

  if (timelineEl) {
    // --- SegmentTimeline : liste explicite <S t="" d="" r=""/> (ISO/IEC 23009-1 §5.3.9.6)
    let number = startNumber;
    let t = Number(timelineEl.querySelector('S')?.getAttribute('t') ?? 0);
    for (const sEl of Array.from(timelineEl.querySelectorAll('S'))) {
      const d = Number(sEl.getAttribute('d') ?? 0);
      const repeat = Number(sEl.getAttribute('r') ?? 0);
      const tAttr = sEl.getAttribute('t');
      if (tAttr !== null) t = Number(tAttr); // @t explicite : saut de timeline
      if (d <= 0) continue;
      const count = repeat < 0 // r négatif : répéter jusqu'à la fin de la période
        ? Math.max(1, Math.ceil(((periodDuration * timescale) - t) / d))
        : repeat + 1;
      for (let i = 0; i < count; i++) {
        segments.push({ number, start: t / timescale, duration: d / timescale });
        number++;
        t += d;
      }
    }
    const segDur = segments.length ? segments[0].duration : periodDuration / Math.max(1, segments.length);
    return { segments, segmentDuration: segDur };
  }

  // --- Durée fixe : @duration × timescale → segments réguliers $Number$
  const d = Number(templateEl.getAttribute('duration') ?? 0);
  if (d <= 0 || periodDuration <= 0) return { segments: [], segmentDuration: 0 };
  const count = Math.ceil((periodDuration * timescale) / d);
  for (let i = 0; i < count; i++) {
    segments.push({ number: startNumber + i, start: (i * d) / timescale, duration: d / timescale });
  }
  return { segments, segmentDuration: d / timescale };
}

/**
 * Parse un MPD XML et retourne les représentations utilisables par le lecteur MSE.
 * @param xmlText contenu du MPD
 * @param mpdUrl URL absolue du MPD (résolution des URLs relatives)
 */
export function parseMpd(xmlText: string, mpdUrl: string): MpdInfo {
  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  const parseError = doc.querySelector('parsererror');
  if (parseError) throw new Error(`MPD invalide : ${parseError.textContent?.slice(0, 200)}`);

  const mpdEl = doc.documentElement;
  if (mpdEl.tagName !== 'MPD') throw new Error('Racine XML != MPD');

  const periodEl = mpdEl.querySelector('Period');
  if (!periodEl) throw new Error('MPD sans Period');

  // Durée : @duration du Period, sinon @mediaPresentationDuration du MPD
  const periodDuration = parseIsoDuration(periodEl.getAttribute('duration') ?? '') ||
    parseIsoDuration(mpdEl.getAttribute('mediaPresentationDuration') ?? '');

  const title = mpdEl.querySelector('ProgramInformation > Title')?.textContent?.trim() ?? 'flux DASH';
  const representations: Representation[] = [];

  for (const asEl of Array.from(periodEl.querySelectorAll('AdaptationSet'))) {
    // Type de contenu : @contentType, sinon déduit de @mimeType
    const asMime = asEl.getAttribute('mimeType') ?? '';
    const kind: TrackKind | null =
      (asEl.getAttribute('contentType') as TrackKind | null) ??
      (asMime.startsWith('video/') ? 'video' : asMime.startsWith('audio/') ? 'audio' : null);
    if (!kind) continue;

    // Le SegmentTemplate peut être porté par l'AdaptationSet ou la Representation.
    const asTemplate = asEl.querySelector(':scope > SegmentTemplate');
    const asCodecs = asEl.getAttribute('codecs');
    const timescale = Number(asTemplate?.getAttribute('timescale') ?? 1) || 1;
    const initTpl = asTemplate?.getAttribute('initialization') ?? null;
    const mediaTpl = asTemplate?.getAttribute('media') ?? null;
    const { segments, segmentDuration } = asTemplate
      ? extractSegments(asTemplate, timescale, periodDuration)
      : { segments: [], segmentDuration: 0 };

    for (const repEl of Array.from(asEl.querySelectorAll(':scope > Representation'))) {
      const id = repEl.getAttribute('id');
      const bandwidth = Number(repEl.getAttribute('bandwidth') ?? 0);
      if (!id || bandwidth <= 0) continue;

      const repTemplate = repEl.querySelector(':scope > SegmentTemplate');
      const tplInit = repTemplate?.getAttribute('initialization') ?? initTpl;
      const tplMedia = repTemplate?.getAttribute('media') ?? mediaTpl;
      if (!tplInit || !tplMedia) continue; // représentation sans template : ignorée (pas de SegmentBase)

      const repTimescale = Number(repTemplate?.getAttribute('timescale') ?? timescale) || 1;
      const repSegments = repTemplate
        ? extractSegments(repTemplate, repTimescale, periodDuration)
        : { segments, segmentDuration };

      const codecs = repEl.getAttribute('codecs') ?? asCodecs ?? '';
      const mimeType = `${kind === 'video' ? 'video/mp4' : 'audio/mp4'}${codecs ? `; codecs="${codecs}"` : ''}`;

      representations.push({
        id,
        kind,
        bandwidth,
        codecs,
        width: Number(repEl.getAttribute('width') ?? 0),
        height: Number(repEl.getAttribute('height') ?? 0),
        mimeType,
        initUrl: absolutize(expandTemplate(tplInit, id, 0), mpdUrl),
        segmentUrl: (n: number) => absolutize(expandTemplate(tplMedia, id, n), mpdUrl),
        segments: repSegments.segments,
        segmentDuration: repSegments.segmentDuration,
      });
    }
  }

  if (!representations.some((r) => r.kind === 'video')) {
    throw new Error('Aucune représentation vidéo exploitable dans le MPD');
  }

  return { url: mpdUrl, title, duration: periodDuration, representations };
}
