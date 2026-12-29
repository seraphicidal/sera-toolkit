import * as cheerio from 'cheerio';
import { SeraError, seraError } from '../errors.js';
import { hostMatchesAny, parseUserUrl } from '../security/url.js';
import { nonEmpty } from '../util/format.js';
import type { DiscoveredHeaders } from './html.js';

export type ManifestKind = 'hls' | 'dash';

export interface ManifestVariant {
  readonly url: string;
  readonly bandwidth?: number;
  readonly averageBandwidth?: number;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly codecs?: string;
  readonly videoCodec?: string;
  readonly audioCodec?: string;
  readonly mimeType?: string;
  readonly audioGroup?: string;
  readonly subtitleGroup?: string;
  readonly representationId?: string;
  readonly isVideoOnly?: boolean;
}

export interface ManifestAudioTrack {
  readonly url?: string;
  readonly groupId?: string;
  readonly name?: string;
  readonly lang?: string;
  readonly codecs?: string;
  readonly mimeType?: string;
  readonly bandwidth?: number;
  readonly channels?: string;
  readonly isDefault?: boolean;
  readonly representationId?: string;
}

export interface ManifestSubtitleTrack {
  readonly url?: string;
  readonly groupId?: string;
  readonly lang: string;
  readonly label: string;
  readonly mimeType?: string;
  readonly isDefault?: boolean;
  readonly forced?: boolean;
}

export interface ManifestInspection {
  readonly kind: ManifestKind;
  readonly url: string;
  readonly drmProtected: boolean;
  readonly drmSystem?: string;
  readonly drmSystems?: readonly string[];
  readonly isLive: boolean;
  readonly isMaster: boolean;
  readonly duration?: number;
  readonly variants: readonly ManifestVariant[];
  readonly audioTracks: readonly ManifestAudioTrack[];
  readonly subtitles: readonly ManifestSubtitleTrack[];
}

export type ManifestFetchText = (
  url: URL,
  maxBytes?: number,
  options?: {
    readonly headers?: Readonly<Record<string, string>>;
    readonly keepCookies?: boolean;
  },
) => Promise<{ body: string; url: string }>;

export interface InspectManifestOptions {
  readonly headers?: DiscoveredHeaders | Readonly<Record<string, string>>;
  readonly allowUrl?: (url: string | URL) => URL;
  readonly allowPrivateAddresses?: boolean;
  readonly blockedHosts?: readonly string[];
  readonly maxBytes?: number;
  readonly checkVariantDrm?: boolean;
}

const DEFAULT_MANIFEST_MAX_BYTES = 2 * 1024 * 1024;

const VIDEO_CODEC_PREFIXES = [
  'avc1',
  'avc3',
  'hvc1',
  'hev1',
  'dvh1',
  'dvhe',
  'av01',
  'vp09',
  'vp9',
  'vp08',
  'vp8',
  'mp4v',
  'theora',
  'h264',
  'h265',
];

const AUDIO_CODEC_PREFIXES = [
  'mp4a',
  'aac',
  'ac-3',
  'ec-3',
  'ac-4',
  'opus',
  'vorbis',
  'mp3',
  'flac',
  'alac',
  'dtsc',
  'dtse',
  'dtsh',
  'dtsl',
  'mlpa',
];

const SUBTITLE_CODEC_PREFIXES = ['wvtt', 'stpp', 'tx3g'];

const WIDEVINE_UUID = 'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed';
const PLAYREADY_UUID = '9a04f079-9840-4286-ab92-e65be0885f95';
const FAIRPLAY_UUID = '94ce86fb-07ff-4f43-adb8-93d2fa968ca2';
const COMMON_PSSH_UUID = '1077efec-c0b2-4d02-ace3-3c1e52e2fb4b';
const CLEARKEY_UUID = 'e2719d58-a985-b3c9-781a-b030af78d30e';

const ISO_DURATION_REGEX =
  /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i;

function toUrl(input: URL | string): URL {
  return typeof input === 'string' ? new URL(input) : input;
}

function resolveManifestUrl(raw: string | undefined, base: URL): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const resolved = new URL(trimmed, base);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined;
    if (resolved.username || resolved.password) return undefined;
    return resolved.toString();
  } catch {
    return undefined;
  }
}

function parsePositiveNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  const n = parsePositiveNumber(raw);
  return n !== undefined ? Math.round(n) : undefined;
}

function splitCodecs(raw: string | undefined): {
  readonly videoCodec?: string;
  readonly audioCodec?: string;
} {
  if (!raw) return {};
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  let videoCodec: string | undefined;
  let audioCodec: string | undefined;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (!videoCodec && VIDEO_CODEC_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      videoCodec = part;
    } else if (!audioCodec && AUDIO_CODEC_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      audioCodec = part;
    }
  }
  return {
    ...(videoCodec ? { videoCodec } : {}),
    ...(audioCodec ? { audioCodec } : {}),
  };
}

function parseHlsAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let index = 0;
  const len = raw.length;

  while (index < len) {
    while (index < len && (raw[index] === ',' || raw[index] === ' ' || raw[index] === '\t')) {
      index += 1;
    }
    if (index >= len) break;

    const eqIndex = raw.indexOf('=', index);
    if (eqIndex < 0) break;

    const key = raw.slice(index, eqIndex).trim().toUpperCase();
    index = eqIndex + 1;

    let value: string;
    if (raw[index] === '"') {
      index += 1;
      const start = index;
      while (index < len && raw[index] !== '"') {
        if (raw[index] === '\\' && index + 1 < len) {
          index += 2;
        } else {
          index += 1;
        }
      }
      value = raw.slice(start, index).replace(/\\"/g, '"');
      if (index < len && raw[index] === '"') index += 1;
    } else {
      const commaIndex = raw.indexOf(',', index);
      if (commaIndex < 0) {
        value = raw.slice(index).trim();
        index = len;
      } else {
        value = raw.slice(index, commaIndex).trim();
        index = commaIndex + 1;
      }
    }

    if (key) attrs[key] = value;
  }

  return attrs;
}

function classifyHlsKeyDrm(attrs: Record<string, string>): string[] {
  const method = (attrs.METHOD ?? '').trim().toUpperCase();
  if (!method || method === 'NONE') return [];

  const keyFormat = (attrs.KEYFORMAT ?? '').trim().toLowerCase();
  const uri = (attrs.URI ?? '').trim().toLowerCase();
  const systems: string[] = [];

  if (
    keyFormat.includes(WIDEVINE_UUID) ||
    keyFormat.includes('widevine') ||
    uri.includes(WIDEVINE_UUID) ||
    uri.includes('widevine')
  ) {
    systems.push('widevine');
  }
  if (
    keyFormat.includes(PLAYREADY_UUID) ||
    keyFormat.includes('playready') ||
    uri.includes(PLAYREADY_UUID) ||
    uri.includes('playready')
  ) {
    systems.push('playready');
  }
  if (
    keyFormat.includes('com.apple.streamingkeydelivery') ||
    keyFormat.includes(FAIRPLAY_UUID) ||
    keyFormat.includes('fairplay') ||
    uri.startsWith('skd://') ||
    uri.includes('fairplay')
  ) {
    systems.push('fairplay');
  }
  if (keyFormat.includes(CLEARKEY_UUID) || keyFormat.includes('clearkey')) {
    systems.push('clearkey');
  }

  const isSampleAes =
    method === 'SAMPLE-AES' || method === 'SAMPLE-AES-CTR' || method === 'SAMPLE-AES-CENC';
  if (isSampleAes && systems.length === 0) {
    systems.push('sample-aes');
  }

  if (
    systems.length === 0 &&
    keyFormat &&
    keyFormat !== 'identity' &&
    keyFormat.startsWith('urn:uuid:')
  ) {
    systems.push('drm');
  }

  return systems;
}

export function parseHlsManifest(text: string, baseUrl: URL | string): ManifestInspection {
  const base = toUrl(baseUrl);
  const lines = text.split(/\r?\n/);
  const variants: ManifestVariant[] = [];
  const audioTracks: ManifestAudioTrack[] = [];
  const subtitles: ManifestSubtitleTrack[] = [];
  const drmSystemsSet = new Set<string>();

  let hasEndList = false;
  let playlistType: string | undefined;
  let segmentCount = 0;
  let durationSum = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? '';
    if (!line) continue;

    if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const attrs = parseHlsAttributes(line.slice(line.indexOf(':') + 1));
      for (const system of classifyHlsKeyDrm(attrs)) {
        drmSystemsSet.add(system);
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const mediaType = (attrs.TYPE ?? '').toUpperCase();
      const resolvedUri = resolveManifestUrl(attrs.URI, base);
      const isDefault = attrs.DEFAULT?.toUpperCase() === 'YES';

      if (mediaType === 'AUDIO') {
        audioTracks.push({
          ...(resolvedUri ? { url: resolvedUri } : {}),
          ...(attrs['GROUP-ID'] ? { groupId: attrs['GROUP-ID'] } : {}),
          ...(attrs.NAME ? { name: attrs.NAME } : {}),
          ...(attrs.LANGUAGE ? { lang: attrs.LANGUAGE } : {}),
          ...(attrs.CHANNELS ? { channels: attrs.CHANNELS } : {}),
          ...(isDefault ? { isDefault: true } : {}),
        });
      } else if (mediaType === 'SUBTITLES') {
        const lang = nonEmpty(attrs.LANGUAGE) ?? 'und';
        const label = nonEmpty(attrs.NAME) ?? lang;
        const forced = attrs.FORCED?.toUpperCase() === 'YES';
        subtitles.push({
          ...(resolvedUri ? { url: resolvedUri } : {}),
          ...(attrs['GROUP-ID'] ? { groupId: attrs['GROUP-ID'] } : {}),
          lang,
          label,
          mimeType: 'text/vtt',
          ...(isDefault ? { isDefault: true } : {}),
          ...(forced ? { forced: true } : {}),
        });
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      let uriLine: string | undefined;
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j]?.trim() ?? '';
        if (!next) continue;
        if (next.startsWith('#')) {
          if (next.startsWith('#EXT-X-STREAM-INF:')) break;
          continue;
        }
        uriLine = next;
        i = j;
        break;
      }

      const resolvedUri = resolveManifestUrl(uriLine, base);
      if (!resolvedUri) continue;

      const bandwidth = parsePositiveInt(attrs.BANDWIDTH);
      const averageBandwidth = parsePositiveInt(attrs['AVERAGE-BANDWIDTH']);
      const resolutionMatch = /^(\d+)x(\d+)$/i.exec((attrs.RESOLUTION ?? '').trim());
      const width = resolutionMatch ? parsePositiveInt(resolutionMatch[1]) : undefined;
      const height = resolutionMatch ? parsePositiveInt(resolutionMatch[2]) : undefined;
      const fps = parsePositiveNumber(attrs['FRAME-RATE']);
      const codecs = nonEmpty(attrs.CODECS);
      const { videoCodec, audioCodec } = splitCodecs(codecs);
      const audioGroup = nonEmpty(attrs.AUDIO);
      const subtitleGroup = nonEmpty(attrs.SUBTITLES);
      const isVideoOnly = Boolean(audioGroup) || (Boolean(videoCodec) && !audioCodec);

      variants.push({
        url: resolvedUri,
        ...(bandwidth ? { bandwidth } : {}),
        ...(averageBandwidth ? { averageBandwidth } : {}),
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(fps ? { fps } : {}),
        ...(codecs ? { codecs } : {}),
        ...(videoCodec ? { videoCodec } : {}),
        ...(audioCodec ? { audioCodec } : {}),
        mimeType: 'application/vnd.apple.mpegurl',
        ...(audioGroup ? { audioGroup } : {}),
        ...(subtitleGroup ? { subtitleGroup } : {}),
        ...(isVideoOnly ? { isVideoOnly: true } : {}),
      });
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const rawDur = line.slice('#EXTINF:'.length).split(',')[0];
      const dur = parsePositiveNumber(rawDur);
      if (dur !== undefined) durationSum += dur;
      segmentCount += 1;
      continue;
    }

    if (line === '#EXT-X-ENDLIST') {
      hasEndList = true;
      continue;
    }

    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim().toUpperCase();
    }
  }

  variants.sort(
    (a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
  );

  const drmSystems = [...drmSystemsSet];
  const isMaster = variants.length > 0;
  const isLive = !isMaster && segmentCount > 0 && !hasEndList && playlistType !== 'VOD';
  const duration = !isMaster && durationSum > 0 ? Math.round(durationSum * 1000) / 1000 : undefined;

  return {
    kind: 'hls',
    url: base.toString(),
    drmProtected: drmSystems.length > 0,
    ...(drmSystems[0] ? { drmSystem: drmSystems[0] } : {}),
    ...(drmSystems.length > 0 ? { drmSystems } : {}),
    isLive,
    isMaster,
    ...(duration !== undefined ? { duration } : {}),
    variants,
    audioTracks,
    subtitles,
  };
}

interface XmlNode {
  readonly type?: string;
  readonly tagName?: string;
  readonly attribs?: Readonly<Record<string, string>>;
  readonly children?: readonly XmlNode[];
  readonly data?: string;
}

interface XmlElement extends XmlNode {
  readonly tagName: string;
}

function localName(tagName: string): string {
  const colon = tagName.indexOf(':');
  return (colon >= 0 ? tagName.slice(colon + 1) : tagName).toLowerCase();
}

function isElementNode(node: XmlNode): node is XmlElement {
  return node.type === 'tag' && typeof node.tagName === 'string';
}

function childElements(
  parent: { readonly children?: readonly XmlNode[] },
  name?: string,
): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of parent.children ?? []) {
    if (!isElementNode(child)) continue;
    if (!name || localName(child.tagName) === name) {
      out.push(child);
    }
  }
  return out;
}

function attrCI(element: XmlElement, target: string): string | undefined {
  const lowerTarget = target.toLowerCase();
  for (const [key, value] of Object.entries(element.attribs ?? {})) {
    const cleanKey = key.toLowerCase();
    if (cleanKey === lowerTarget || localName(cleanKey) === lowerTarget) {
      return value;
    }
  }
  return undefined;
}

function textContent(element: XmlElement): string {
  let out = '';
  for (const child of element.children ?? []) {
    if (child.type === 'text' && typeof child.data === 'string') {
      out += child.data;
    } else if (isElementNode(child)) {
      out += textContent(child);
    }
  }
  return out.trim();
}

function isXmlNode(value: unknown): value is XmlNode {
  return typeof value === 'object' && value !== null;
}

function resolveChildBaseUrl(element: XmlElement, parentBase: URL): URL {
  const baseEl = childElements(element, 'baseurl')[0];
  if (!baseEl) return parentBase;
  const raw = textContent(baseEl);
  if (!raw) return parentBase;
  try {
    const resolved = new URL(raw, parentBase);
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
      return resolved;
    }
  } catch {
    return parentBase;
  }
  return parentBase;
}

function parseIso8601Duration(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = ISO_DURATION_REGEX.exec(raw.trim());
  if (!match) return undefined;
  const years = Number(match[1] ?? 0);
  const months = Number(match[2] ?? 0);
  const days = Number(match[3] ?? 0);
  const hours = Number(match[4] ?? 0);
  const minutes = Number(match[5] ?? 0);
  const seconds = Number(match[6] ?? 0);
  const total =
    years * 365 * 86400 +
    months * 30 * 86400 +
    days * 86400 +
    hours * 3600 +
    minutes * 60 +
    seconds;
  return Number.isFinite(total) && total > 0 ? Math.round(total * 1000) / 1000 : undefined;
}

function parseDashFrameRate(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.includes('/')) {
    const [numStr, denStr] = trimmed.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
    return undefined;
  }
  return parsePositiveNumber(trimmed);
}

function detectDashContentProtection(element: XmlElement, systems: Set<string>): void {
  const scheme = (attrCI(element, 'schemeIdUri') ?? '').trim().toLowerCase();
  const value = (attrCI(element, 'value') ?? '').trim().toLowerCase();
  const hasDefaultKid = Boolean(attrCI(element, 'default_KID'));

  if (scheme.includes(WIDEVINE_UUID) || scheme.includes('widevine')) {
    systems.add('widevine');
  }
  if (scheme.includes(PLAYREADY_UUID) || scheme.includes('playready')) {
    systems.add('playready');
  }
  if (scheme.includes(FAIRPLAY_UUID) || scheme.includes('fairplay')) {
    systems.add('fairplay');
  }
  if (scheme.includes(CLEARKEY_UUID) || scheme.includes('clearkey')) {
    systems.add('clearkey');
  }
  if (scheme.includes(COMMON_PSSH_UUID)) {
    systems.add('cenc');
  }
  if (
    scheme === 'urn:mpeg:dash:mp4protection:2011' &&
    (!value || value === 'cenc' || value === 'cbcs' || value === 'cbc1' || value === 'cens')
  ) {
    systems.add('cenc');
  }
  if (hasDefaultKid) {
    systems.add('cenc');
  }

  for (const child of childElements(element)) {
    const name = localName(child.tagName);
    if (name === 'pssh') {
      systems.add('cenc');
    } else if (name === 'pro') {
      systems.add('playready');
    }
  }
}

function collectContentProtections(container: XmlElement, systems: Set<string>): void {
  for (const cp of childElements(container, 'contentprotection')) {
    detectDashContentProtection(cp, systems);
  }
}

export function parseDashManifest(xml: string, baseUrl: URL | string): ManifestInspection {
  const base = toUrl(baseUrl);
  const $ = cheerio.load(xml, { xml: true });
  const rawRoot: unknown = $.root()[0];
  const mpd = isXmlNode(rawRoot) ? childElements(rawRoot, 'mpd')[0] : undefined;

  const variants: ManifestVariant[] = [];
  const audioTracks: ManifestAudioTrack[] = [];
  const subtitles: ManifestSubtitleTrack[] = [];
  const seenSubtitles = new Set<string>();
  const drmSystemsSet = new Set<string>();

  if (!mpd) {
    return {
      kind: 'dash',
      url: base.toString(),
      drmProtected: false,
      isLive: false,
      isMaster: false,
      variants,
      audioTracks,
      subtitles,
    };
  }

  const mpdType = (attrCI(mpd, 'type') ?? 'static').trim().toLowerCase();
  const isLive = mpdType === 'dynamic';
  let duration = parseIso8601Duration(attrCI(mpd, 'mediaPresentationDuration'));
  const mpdBase = resolveChildBaseUrl(mpd, base);
  collectContentProtections(mpd, drmSystemsSet);

  for (const period of childElements(mpd, 'period')) {
    duration ??= parseIso8601Duration(attrCI(period, 'duration'));
    const periodBase = resolveChildBaseUrl(period, mpdBase);
    collectContentProtections(period, drmSystemsSet);

    for (const adaptationSet of childElements(period, 'adaptationset')) {
      const setBase = resolveChildBaseUrl(adaptationSet, periodBase);
      collectContentProtections(adaptationSet, drmSystemsSet);

      const setContentType = (attrCI(adaptationSet, 'contentType') ?? '').trim().toLowerCase();
      const setMimeType = attrCI(adaptationSet, 'mimeType')?.trim();
      const setCodecs = attrCI(adaptationSet, 'codecs')?.trim();
      const setWidth = parsePositiveInt(attrCI(adaptationSet, 'width'));
      const setHeight = parsePositiveInt(attrCI(adaptationSet, 'height'));
      const setFps = parseDashFrameRate(attrCI(adaptationSet, 'frameRate'));
      const setLang = attrCI(adaptationSet, 'lang')?.trim();
      const setLabelEl = childElements(adaptationSet, 'label')[0];
      const setLabel = setLabelEl ? textContent(setLabelEl) : undefined;
      const setChannels = attrCI(
        childElements(adaptationSet, 'audiochannelconfiguration')[0] ?? adaptationSet,
        'value',
      );

      const representations = childElements(adaptationSet, 'representation');

      const setMimeLower = (setMimeType ?? '').toLowerCase();
      const setCodecsLower = (setCodecs ?? '').toLowerCase();
      const isSubtitleSet =
        setContentType === 'text' ||
        setMimeLower.startsWith('text/') ||
        setMimeLower.includes('ttml') ||
        setMimeLower.includes('vtt') ||
        SUBTITLE_CODEC_PREFIXES.some((prefix) => setCodecsLower.startsWith(prefix));

      if (isSubtitleSet) {
        const lang = nonEmpty(setLang) ?? 'und';
        const label = nonEmpty(setLabel) ?? lang;
        const firstRep = representations[0];
        const repBase = firstRep ? resolveChildBaseUrl(firstRep, setBase) : setBase;
        const subUrl = repBase.toString() !== base.toString() ? repBase.toString() : undefined;
        const subMime = (firstRep ? attrCI(firstRep, 'mimeType') : undefined) ?? setMimeType;
        const subKey = `${lang}|${label}|${subUrl ?? ''}`;
        if (!seenSubtitles.has(subKey)) {
          seenSubtitles.add(subKey);
          subtitles.push({
            lang,
            label,
            ...(subUrl ? { url: subUrl } : {}),
            ...(subMime ? { mimeType: subMime } : {}),
          });
        }
        continue;
      }

      for (const rep of representations) {
        collectContentProtections(rep, drmSystemsSet);

        const repId = attrCI(rep, 'id')?.trim();
        const repBase = resolveChildBaseUrl(rep, setBase);
        const mimeType = attrCI(rep, 'mimeType')?.trim() ?? setMimeType;
        const mimeLower = (mimeType ?? '').toLowerCase();
        const codecs = attrCI(rep, 'codecs')?.trim() ?? setCodecs;
        const codecsLower = (codecs ?? '').toLowerCase();
        const bandwidth = parsePositiveInt(attrCI(rep, 'bandwidth'));
        const width = parsePositiveInt(attrCI(rep, 'width')) ?? setWidth;
        const height = parsePositiveInt(attrCI(rep, 'height')) ?? setHeight;
        const fps = parseDashFrameRate(attrCI(rep, 'frameRate')) ?? setFps;
        const { videoCodec, audioCodec } = splitCodecs(codecs);

        const isSubtitleRep =
          mimeLower.startsWith('text/') ||
          mimeLower.includes('ttml') ||
          mimeLower.includes('vtt') ||
          SUBTITLE_CODEC_PREFIXES.some((prefix) => codecsLower.startsWith(prefix));

        if (isSubtitleRep) {
          const lang = nonEmpty(setLang) ?? 'und';
          const label = nonEmpty(setLabel) ?? lang;
          const subUrl = repBase.toString() !== base.toString() ? repBase.toString() : undefined;
          const subKey = `${lang}|${label}|${subUrl ?? ''}`;
          if (!seenSubtitles.has(subKey)) {
            seenSubtitles.add(subKey);
            subtitles.push({
              lang,
              label,
              ...(subUrl ? { url: subUrl } : {}),
              ...(mimeType ? { mimeType } : {}),
            });
          }
          continue;
        }

        const isAudio =
          setContentType === 'audio' ||
          mimeLower.startsWith('audio/') ||
          (!videoCodec && !width && !height && Boolean(audioCodec));

        if (isAudio) {
          const repChannelEl = childElements(rep, 'audiochannelconfiguration')[0];
          const channels =
            (repChannelEl ? attrCI(repChannelEl, 'value') : undefined) ?? setChannels;
          const trackUrl = repBase.toString();
          audioTracks.push({
            url: trackUrl,
            ...(repId ? { representationId: repId } : {}),
            ...(setLabel ? { name: setLabel } : {}),
            ...(setLang ? { lang: setLang } : {}),
            ...(codecs ? { codecs } : {}),
            ...(mimeType ? { mimeType } : {}),
            ...(bandwidth ? { bandwidth } : {}),
            ...(channels ? { channels } : {}),
          });
          continue;
        }

        const isVideo =
          setContentType === 'video' ||
          mimeLower.startsWith('video/') ||
          Boolean(width) ||
          Boolean(height) ||
          Boolean(videoCodec);

        if (isVideo) {
          variants.push({
            url: repBase.toString(),
            ...(repId ? { representationId: repId } : {}),
            ...(bandwidth ? { bandwidth } : {}),
            ...(width ? { width } : {}),
            ...(height ? { height } : {}),
            ...(fps ? { fps } : {}),
            ...(codecs ? { codecs } : {}),
            ...(videoCodec ? { videoCodec } : {}),
            ...(audioCodec ? { audioCodec } : {}),
            ...(mimeType ? { mimeType } : {}),
            ...(!audioCodec ? { isVideoOnly: true } : {}),
          });
        }
      }
    }
  }

  variants.sort(
    (a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
  );
  audioTracks.sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0));

  const drmSystems = [...drmSystemsSet];
  return {
    kind: 'dash',
    url: base.toString(),
    drmProtected: drmSystems.length > 0,
    ...(drmSystems[0] ? { drmSystem: drmSystems[0] } : {}),
    ...(drmSystems.length > 0 ? { drmSystems } : {}),
    isLive,
    isMaster: variants.length > 0 || audioTracks.length > 0,
    ...(duration !== undefined ? { duration } : {}),
    variants,
    audioTracks,
    subtitles,
  };
}

function sanitizeHeaderValue(value: string): string | undefined {
  if (/[\r\n\0\x00-\x1f\x7f]/.test(value)) return undefined;
  const clean = value.trim();
  return clean || undefined;
}

function sanitizeUrlHeader(value: string, originOnly: boolean): string | undefined {
  const clean = sanitizeHeaderValue(value);
  if (!clean) return undefined;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    if (originOnly) return parsed.origin;
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function normalizeFetchHeaders(
  headers: InspectManifestOptions['headers'],
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(headers)) {
    if (typeof rawValue !== 'string') continue;
    const lower = key.toLowerCase();
    if (lower === 'referer') {
      const value = sanitizeUrlHeader(rawValue, false);
      if (value) out.referer = value;
    } else if (lower === 'origin') {
      const value = sanitizeUrlHeader(rawValue, true);
      if (value) out.origin = value;
    } else if (lower === 'useragent' || lower === 'user-agent') {
      const value = sanitizeHeaderValue(rawValue);
      if (value) out['user-agent'] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateManifestUrl(raw: URL | string, options: InspectManifestOptions): URL {
  const parsed = parseUserUrl(typeof raw === 'string' ? raw : raw.toString(), {
    allowPrivateAddresses: options.allowPrivateAddresses,
  });
  if (options.blockedHosts?.length && hostMatchesAny(parsed.url.hostname, options.blockedHosts)) {
    throw seraError('BLOCKED_ADDRESS', { detail: `blocked host ${parsed.url.hostname}` });
  }
  if (options.allowUrl) {
    return options.allowUrl(parsed.url);
  }
  return parsed.url;
}

function tryValidateUrl(
  raw: string | undefined,
  options: InspectManifestOptions,
): string | undefined {
  if (!raw) return undefined;
  try {
    return validateManifestUrl(raw, options).toString();
  } catch {
    return undefined;
  }
}

function detectManifestKind(body: string): ManifestKind | undefined {
  const head = body.trimStart().slice(0, 2048);
  if (head.startsWith('#EXTM3U') || head.includes('#EXT-X-')) return 'hls';
  if (/<(?:[a-z0-9_-]+:)?MPD\b/i.test(head) || head.includes('urn:mpeg:dash:schema:mpd')) {
    return 'dash';
  }
  return undefined;
}

export async function inspectManifest(
  url: URL | string,
  fetchText: ManifestFetchText,
  options: InspectManifestOptions = {},
): Promise<ManifestInspection> {
  const validatedUrl = validateManifestUrl(url, options);
  const maxBytes = options.maxBytes ?? DEFAULT_MANIFEST_MAX_BYTES;
  const headers = normalizeFetchHeaders(options.headers);

  const response = await fetchText(validatedUrl, maxBytes, headers ? { headers } : undefined);
  const finalUrl = validateManifestUrl(response.url || validatedUrl, options);

  const kind = detectManifestKind(response.body);
  if (!kind) {
    throw seraError('UNSUPPORTED_SOURCE', {
      detail: `manifest: ${finalUrl.hostname} did not return a valid HLS or DASH manifest`,
    });
  }

  const parsed =
    kind === 'hls'
      ? parseHlsManifest(response.body, finalUrl)
      : parseDashManifest(response.body, finalUrl);

  const safeVariants: ManifestVariant[] = [];
  for (const variant of parsed.variants) {
    const safeUrl = tryValidateUrl(variant.url, options);
    if (safeUrl) safeVariants.push({ ...variant, url: safeUrl });
  }

  const safeAudioTracks: ManifestAudioTrack[] = [];
  for (const track of parsed.audioTracks) {
    if (!track.url) {
      safeAudioTracks.push(track);
      continue;
    }
    const safeUrl = tryValidateUrl(track.url, options);
    if (safeUrl) safeAudioTracks.push({ ...track, url: safeUrl });
  }

  const safeSubtitles: ManifestSubtitleTrack[] = [];
  for (const sub of parsed.subtitles) {
    if (!sub.url) {
      safeSubtitles.push(sub);
      continue;
    }
    const safeUrl = tryValidateUrl(sub.url, options);
    if (safeUrl) safeSubtitles.push({ ...sub, url: safeUrl });
  }

  let drmProtected = parsed.drmProtected;
  let drmSystem = parsed.drmSystem;
  let drmSystems = parsed.drmSystems;
  let isLive = parsed.isLive;
  let duration = parsed.duration;

  if (
    kind === 'hls' &&
    parsed.isMaster &&
    !drmProtected &&
    options.checkVariantDrm !== false &&
    safeVariants.length > 0
  ) {
    const firstVariantUrl = safeVariants[0]!.url;
    try {
      const variantValidated = validateManifestUrl(firstVariantUrl, options);
      const variantResponse = await fetchText(
        variantValidated,
        maxBytes,
        headers ? { headers } : undefined,
      );
      const variantFinalUrl = validateManifestUrl(variantResponse.url || variantValidated, options);
      const variantParsed = parseHlsManifest(variantResponse.body, variantFinalUrl);
      if (variantParsed.drmProtected) {
        drmProtected = true;
        drmSystem = variantParsed.drmSystem;
        drmSystems = variantParsed.drmSystems;
      }
      if (variantParsed.isLive) {
        isLive = true;
      }
      if (duration === undefined && variantParsed.duration !== undefined) {
        duration = variantParsed.duration;
      }
    } catch (error) {
      if (error instanceof SeraError && error.code === 'CANCELLED') {
        throw error;
      }
    }
  }

  return {
    kind: parsed.kind,
    url: finalUrl.toString(),
    drmProtected,
    ...(drmSystem ? { drmSystem } : {}),
    ...(drmSystems?.length ? { drmSystems } : {}),
    isLive,
    isMaster: parsed.isMaster,
    ...(duration !== undefined ? { duration } : {}),
    variants: safeVariants,
    audioTracks: safeAudioTracks,
    subtitles: safeSubtitles,
  };
}
