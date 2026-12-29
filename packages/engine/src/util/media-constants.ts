export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'avif',
  'bmp',
  'heic',
  'tif',
  'tiff',
]);

export const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp3',
  'm4a',
  'aac',
  'opus',
  'ogg',
  'oga',
  'wav',
  'flac',
  'wma',
]);

export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp4',
  'm4v',
  'mov',
  'webm',
  'mkv',
  'avi',
  'flv',
  'ts',
  'ogv',
]);

export const MANIFEST_EXTENSIONS: ReadonlySet<string> = new Set([
  'm3u8',
  'm3u',
  'mpd',
  'ism',
  'isml',
]);

export const ARCHIVE_DOC_EXTENSIONS: ReadonlySet<string> = new Set([
  'pdf',
  'iso',
  'zip',
  'tar',
  '7z',
  'epub',
]);

export const TAGGABLE_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set(['mp3', 'm4a', 'opus']);

export const PROBEABLE_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp4',
  'webm',
  'mov',
  'mkv',
  'mp3',
  'm4a',
  'opus',
  'wav',
  'flac',
  'ogg',
]);

export const MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp4',
  'm4v',
  'mov',
  'webm',
  'mkv',
  'avi',
  'flv',
  'ts',
  'm3u8',
  'mpd',
  ...AUDIO_EXTENSIONS,
  ...IMAGE_EXTENSIONS,
  'gif',
  ...ARCHIVE_DOC_EXTENSIONS,
]);

export const MIME_TYPES: Readonly<Record<string, string>> = {
  srt: 'application/x-subrip',
  vtt: 'text/vtt',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  opus: 'audio/opus',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  gif: 'image/gif',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  iso: 'application/x-iso9660-image',
  tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed',
  apk: 'application/vnd.android.package-archive',
  dmg: 'application/x-apple-diskimage',
  exe: 'application/x-msdownload',
  epub: 'application/epub+zip',
  zip: 'application/zip',
  bin: 'application/octet-stream',
};

export const DIRECT_STREAM_CDN_HOSTS: readonly string[] = [
  'pbs.twimg.com',
  'video.twimg.com',
  'i.redd.it',
  'preview.redd.it',
  'external-preview.redd.it',
  'cdn.bsky.app',
  'video.bsky.app',
  'cdninstagram.com',
  'fbcdn.net',
  'i.imgur.com',
  'media.giphy.com',
  'media.tenor.com',
  'i.pinimg.com',
  'v1.pinimg.com',
  'lh3.googleusercontent.com',
  'yt3.ggpht.com',
  'i.ytimg.com',
];
