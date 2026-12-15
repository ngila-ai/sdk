// Server-side JavaScript client for the Ngila HTTP API.
export class NgilaError extends Error {
  constructor(message, options) { super(message, options); this.name = new.target.name; }
}
export class APIError extends NgilaError {}
export class APIConnectionError extends NgilaError {}
export class APITimeoutError extends APIConnectionError {}
export class APIUserAbortError extends APIConnectionError {}
export class AuthenticationError extends APIError {}
export class BadRequestError extends APIError {}
export class InsufficientCreditError extends APIError {}
export class PermissionDeniedError extends APIError {}
export class NotFoundError extends APIError {}
export class PayloadTooLargeError extends APIError {}
export class RateLimitError extends APIError {}
export class UnprocessableEntityError extends APIError {}
export class InternalServerError extends APIError {}

const statusErrors = {401: AuthenticationError, 400: BadRequestError, 402: InsufficientCreditError, 403: PermissionDeniedError, 404: NotFoundError, 413: PayloadTooLargeError, 429: RateLimitError, 422: UnprocessableEntityError};

export class NgilaClient {
  constructor({apiKey = process.env.NGILA_API_KEY, baseURL = 'https://api.ngila.ai', timeout = 100000} = {}) {
    if (!apiKey) throw new Error('Set NGILA_API_KEY');
    this.apiKey = apiKey;
    this.baseURL = baseURL.replace(/\/$/, '');
    this.timeout = timeout;
  }

  async request(path, body, {signal, affinity} = {}) {
    const deadline = signal ?? AbortSignal.timeout(this.timeout);
    const form = body?.assets && Object.keys(body.assets).length ? multipart(body) : null;
    const encoded = form ? form.data : JSON.stringify(body);
    const size = form ? form.size : encoded === undefined ? 0 : Buffer.byteLength(encoded);
    if (size > REQUEST_LIMIT) {
      throw new RangeError(`The request is ${(size / 1048576).toFixed(1)} MiB; the limit is 32 MiB. Send fewer or smaller files.`);
    }
    let response;
    try {
      response = await fetch(this.baseURL + path, {
        method: body === undefined ? 'GET' : 'POST',
        // FormData sets its own multipart Content-Type with the boundary
        headers: {Authorization: 'Bearer ' + this.apiKey,
          ...(typeof encoded === 'string' ? {'Content-Type': 'application/json'} : {}),
          ...(affinity ? {'X-Ngila-Affinity': affinity} : {})},
        body: encoded,
        signal: deadline,
      });
    } catch (cause) {
      if (deadline.aborted) {
        const Failure = deadline.reason?.name === 'TimeoutError' ? APITimeoutError : APIUserAbortError;
        throw new Failure('Request interrupted', {cause});
      }
      throw new APIConnectionError('Connection failed', {cause});
    }
    if (!response.ok) {
      const Failure = statusErrors[response.status] ?? (response.status >= 500 ? InternalServerError : APIError);
      // {"detail": message, "code": "file_too_large", "param": "assets[\"<clip>\"]"}
      const raw = await response.text();
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      const error = new Failure(typeof body.detail === 'string' ? body.detail : raw);
      error.status = response.status;
      error.code = body.code;
      error.param = body.param;
      throw error;
    }
    return response.json();
  }

  models(options) { return this.request('/v1/models', undefined, options); }
  async systemOne(body, options) {
    let assets;
    if (body.assets) {
      const entries = await Promise.all(Object.entries(body.assets).map(async ([ref, item]) => {
        const value = await item;   // image() / audio() / video() of a path or URL return a Promise
        return [ref, isAsset(value) ? value : await asset(value)];
      }));
      assets = Object.fromEntries(entries);
    }
    return this.request('/v1/systemone', {model:'ngila-judge', ...body, ...(assets ? {assets} : {})}, options);
  }
}

// Media: image(), audio(), video() and asset() take a path, an http(s) URL or bytes. Paths are read and URLs
// downloaded on this machine; the API itself accepts only the file bytes.
//
// The client prepares each file so the API accepts it, and leaves a file that already fits unchanged:
// - Images (needs the optional sharp package: npm install sharp): turned upright by their EXIF orientation,
//   scaled to fit the limits with the aspect ratio kept, and converted to PNG or JPEG.
// - Audio and video (needs ffmpeg and ffprobe on PATH): converted when the format, codec, frame size, frame rate
//   or file size is outside the limits. Audio becomes 16 kHz mono FLAC; video becomes H.264 MP4 with its
//   soundtrack as 16 kHz mono AAC.
// Nothing is cut: a recording or video outside 0.5 to 120 seconds is rejected. Without sharp or ffmpeg, a file
// is sent as it is, and one that is checked locally and found outside the limits is rejected.
// Pass {prepare: false} to send the bytes exactly as given.
export const FILE_LIMIT = 16 * 1024 * 1024;
export const REQUEST_LIMIT = 32 * 1024 * 1024;
export const INPUT_LIMIT = 1024 * 1024 * 1024;
export const LIMITS = {
  image: {minSide: 280, maxSide: 1568, minPixels: 78400, maxPixels: 2458624, readPixels: 1638400},
  audio: {seconds: [0.5, 120], rates: [8000, 48000]},
  video: {seconds: [0.5, 120], minSide: 128, maxSide: 1280, maxPixels: 1280 * 720, maxFps: 30,
          codecs: ['h264', 'hevc', 'vp8', 'vp9', 'mpeg4'], count: 4},
};
const FORMATS = {image: ['png', 'jpg'], audio: ['wav', 'flac', 'mp3'], video: ['mp4', 'mov', 'webm', 'mkv']};
const AUDIO_CODECS = {wav: 'pcm_', flac: 'flac', mp3: 'mp3'};
const HEIF_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'avif', 'avis'];
const isAsset = item => item && typeof item === 'object' && typeof item.data_base64 === 'string';
const isBytes = source => source instanceof Uint8Array || source instanceof ArrayBuffer;
const isURL = source => (typeof source === 'string' && /^https?:\/\//i.test(source)) || source instanceof URL;
const label = source => typeof source === 'string' || source instanceof URL ? JSON.stringify(String(source)) : 'the file';
const mib = n => (n / 1048576).toFixed(1) + ' MiB';

/** [type, format] of a file the API accepts, from its first bytes, or null. */
export function sniff(bytes) {
  const b = bytes.subarray(0, 64);
  const ascii = (from, to) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return ['image', 'png'];
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return ['image', 'jpg'];
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return ['audio', 'wav'];
  if (ascii(0, 4) === 'fLaC') return ['audio', 'flac'];
  if (ascii(0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06))) return ['audio', 'mp3'];
  if (ascii(4, 8) === 'ftyp' && !['M4A ', 'M4B ', 'M4P ', ...HEIF_BRANDS].includes(ascii(8, 12))) {
    return ['video', ascii(8, 10) === 'qt' ? 'mov' : 'mp4'];
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return ['video', ascii(0, 64).includes('webm') ? 'webm' : 'mkv'];
  return null;
}

/** [width, height] from a PNG or JPEG header, or null. */
export function imageSize(b) {
  if (b[0] === 0x89 && b[1] === 0x50 && b.length >= 24) {
    const v = new DataView(b.buffer, b.byteOffset); return [v.getUint32(16), v.getUint32(20)];
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    const v = new DataView(b.buffer, b.byteOffset);
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return [v.getUint16(i + 7), v.getUint16(i + 5)];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      i += 2 + v.getUint16(i + 2);
    }
  }
  return null;
}

async function fsp() { return import('node:fs/promises'); }

/** A local path holding the source, and a cleanup function (temporary copies of bytes and downloads). */
async function local(source) {
  const fs = await fsp();
  if (typeof source === 'string' && !isURL(source)) {
    if ((await fs.stat(source)).size > INPUT_LIMIT) throw new RangeError(`${label(source)} is larger than ${mib(INPUT_LIMIT)}`);
    return {path: source, done: async () => {}};
  }
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const dir = await fs.mkdtemp(join(tmpdir(), 'ngila-'));
  const path = join(dir, 'input');
  const done = () => fs.rm(dir, {recursive: true, force: true});
  try {
    if (isBytes(source)) {
      if (source.byteLength > INPUT_LIMIT) throw new RangeError(`The file is larger than ${mib(INPUT_LIMIT)}`);
      await fs.writeFile(path, new Uint8Array(source));
    } else if (isURL(source)) {
      const response = await fetch(source, {signal: AbortSignal.timeout(60000), headers: {'User-Agent': 'ngila-js'}});
      if (!response.ok) throw new Error(`Downloading ${label(source)} failed with HTTP ${response.status}`);
      const out = await fs.open(path, 'w');
      try {
        let total = 0;
        for await (const chunk of response.body) {
          total += chunk.length;
          if (total > INPUT_LIMIT) throw new RangeError(`${label(source)} is larger than ${mib(INPUT_LIMIT)}`);
          await out.write(chunk);
        }
      } finally { await out.close(); }
    } else {
      throw new TypeError('Expected a path, an http(s) URL or bytes');
    }
    return {path, done};
  } catch (error) { await done(); throw error; }
}

async function readLimited(path, source, hint = '') {
  const fs = await fsp();
  const size = (await fs.stat(path)).size;
  if (size > FILE_LIMIT) throw new RangeError(`${label(source)} is ${mib(size)}; the limit is 16 MiB.${hint}`);
  return new Uint8Array(await fs.readFile(path));
}

async function head(path, n = 65536) {
  const fs = await fsp();
  const file = await fs.open(path, 'r');
  try { const {buffer, bytesRead} = await file.read(new Uint8Array(n), 0, n, 0); return buffer.subarray(0, bytesRead); }
  finally { await file.close(); }
}

/** The bytes of a path, an http(s) URL or bytes; at most `limit` bytes. */
export async function readSource(source, limit = FILE_LIMIT) {
  if (isBytes(source)) {
    const bytes = new Uint8Array(source);
    if (bytes.length > limit) throw new RangeError(`The file is larger than ${mib(limit)}`);
    return bytes;
  }
  const {path, done} = await local(source);
  try {
    const fs = await fsp();
    if ((await fs.stat(path)).size > limit) throw new RangeError(`${label(source)} is larger than ${mib(limit)}`);
    return new Uint8Array(await fs.readFile(path));
  } finally { await done(); }
}

// ---------------------------------------------------------------- images

let sharpModule;
async function loadSharp() {
  if (sharpModule === undefined) {
    try { sharpModule = (await import('sharp')).default; } catch { sharpModule = null; }
  }
  return sharpModule;
}

/** The factor that brings an image within the limits, read size included; 1 when it already fits. Only uniform
 * scaling, so Box coordinates stay fractions of the same picture; an aspect ratio past 5.6:1 is rejected. */
function imageScale(width, height) {
  const L = LIMITS.image;
  let scale = Math.min(1, L.maxSide / Math.max(width, height), Math.sqrt(L.readPixels / (width * height)));
  if (scale === 1 && (Math.min(width, height) < L.minSide || width * height < L.minPixels)) {
    scale = Math.max(L.minSide / Math.min(width, height), Math.sqrt(L.minPixels / (width * height)));
  }
  const w = Math.round(width * scale), h = Math.round(height * scale);
  if (!(Math.min(w, h) >= L.minSide && Math.max(w, h) <= L.maxSide && w * h >= L.minPixels)) {
    throw new RangeError(`The image is ${width}x${height}; its aspect ratio is too extreme to fit ${L.minSide}-${L.maxSide} pixels a side without padding. Crop it first.`);
  }
  return scale;
}

function checkImage([width, height], source) {
  const L = LIMITS.image;
  if (!(Math.min(width, height) >= L.minSide && Math.max(width, height) <= L.maxSide
        && width * height >= L.minPixels && width * height <= L.maxPixels)) {
    throw new RangeError(`${label(source)} is ${width}x${height}; each side must be ${L.minSide}-${L.maxSide} pixels. Install sharp (npm install sharp) to have the client resize it.`);
  }
}

async function prepareImage(path, source) {
  const top = await head(path);
  const found = sniff(top);
  const sharp = await loadSharp();
  if (!sharp) {
    if (!found || found[0] !== 'image') throw new TypeError(`${label(source)} is not PNG or JPEG. Install sharp (npm install sharp) to have the client convert it.`);
    const size = imageSize(top);
    if (size) checkImage(size, source);
    return [await readLimited(path, source, ' Install sharp (npm install sharp) to have the client shrink it.'), found[1]];
  }
  try {
    return await sharpImage(sharp, path, source);
  } catch (error) {
    if (error.ngila || !(await hasFfmpeg())) throw error;
    // sharp's prebuilt libvips cannot decode HEVC-coded HEIC (iPhone photos); ffmpeg 7+ can
    const tmp = await tempDir();
    try {
      await convert(['-i', path, '-frames:v', '1', tmp.join('image.png')]);
      return await sharpImage(sharp, tmp.join('image.png'), source, true);
    } catch (inner) {
      throw inner.ngila ? inner : new TypeError(`${label(source)} could not be read as an image (${error.message})`);
    } finally { await tmp.done(); }
  }
}

const ngilaError = (Kind, message) => Object.assign(new Kind(message), {ngila: true});

async function sharpImage(sharp, path, source, converted = false) {
  const meta = await sharp(path).metadata();
  if ((meta.pages ?? 1) > 1) throw ngilaError(TypeError, `${label(source)} is animated; send one frame as an image, or send it as a video`);
  const turned = (meta.orientation ?? 1) >= 5;
  const [width, height] = turned ? [meta.height, meta.width] : [meta.width, meta.height];
  let scale;
  try { scale = imageScale(width, height); } catch (error) { error.ngila = true; throw error; }
  // a file decoded by ffmpeg from another format is a photo: re-encode it as JPEG rather than keep the PNG
  let fmt = converted ? undefined : {png: 'png', jpeg: 'jpg'}[meta.format];
  if (fmt && (meta.orientation ?? 1) === 1 && scale === 1 && (await (await fsp()).stat(path)).size <= FILE_LIMIT) {
    return [await readLimited(path, source), fmt];    // already fits: sent unchanged
  }
  let pipeline = sharp(path).rotate();
  if (scale !== 1) pipeline = pipeline.resize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), {fit: 'fill'});
  if (meta.hasAlpha || fmt === 'png') { pipeline = pipeline.png(); fmt = 'png'; }
  else { pipeline = pipeline.flatten({background: '#ffffff'}).jpeg({quality: 90}); fmt = 'jpg'; }
  const data = new Uint8Array(await pipeline.toBuffer());
  if (data.length > FILE_LIMIT) throw ngilaError(RangeError, `${label(source)} is ${mib(data.length)} after preparation; the limit is 16 MiB`);
  return [data, fmt];
}

// ---------------------------------------------------------------- audio and video

let ffmpegFound;
async function run(cmd, args) {
  const {execFile} = await import('node:child_process');
  return new Promise((resolve, reject) => execFile(cmd, args, {maxBuffer: 64 << 20, timeout: 1800000},
    (error, stdout, stderr) => error ? reject(Object.assign(error, {stderr})) : resolve(stdout)));
}
async function hasFfmpeg() {
  if (ffmpegFound === undefined) {
    try { await run('ffmpeg', ['-version']); await run('ffprobe', ['-version']); ffmpegFound = true; } catch { ffmpegFound = false; }
  }
  return ffmpegFound;
}
async function probe(path) {
  try { return JSON.parse(await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path])); }
  catch { return null; }
}
async function convert(args) {
  try { await run('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args]); }
  catch (error) { throw new Error('ffmpeg could not convert the file: ' + String(error.stderr ?? error.message).trim().slice(-300)); }
}
const rate = text => { const [n, d = '1'] = String(text ?? '0').split('/'); const r = Number(n) / Number(d); return Number.isFinite(r) ? r : 0; };
const duration = (info, stream) => Number(stream.duration ?? info.format?.duration ?? 0) || 0;
function checkSeconds(seconds, [low, high], kind, source) {
  if (!(seconds >= low && seconds <= high)) {
    throw new RangeError(`${label(source)} is ${seconds.toFixed(2)} s long; ${kind} must be ${low} to ${high} seconds. Nothing is cut: trim it first.`);
  }
}
async function tempDir() {
  const fs = await fsp(); const {tmpdir} = await import('node:os'); const {join} = await import('node:path');
  const dir = await fs.mkdtemp(join(tmpdir(), 'ngila-'));
  return {dir, join: name => join(dir, name), done: () => fs.rm(dir, {recursive: true, force: true})};
}

async function prepareAudio(path, source) {
  const found = sniff(await head(path, 64));
  if (!(await hasFfmpeg())) {
    if (!found || found[0] !== 'audio') throw new TypeError(`${label(source)} is not WAV, FLAC or MP3. Install ffmpeg to have the client convert it.`);
    return [await readLimited(path, source, ' Install ffmpeg to have the client compress it.'), found[1]];
  }
  const info = await probe(path);
  const stream = (info?.streams ?? []).find(s => s.codec_type === 'audio');
  if (!stream) throw new TypeError(`${label(source)} has no sound that ffmpeg can read`);
  checkSeconds(duration(info, stream), LIMITS.audio.seconds, 'audio', source);
  const sampleRate = Number(stream.sample_rate ?? 0);
  const size = (await (await fsp()).stat(path)).size;
  if (found?.[0] === 'audio' && String(stream.codec_name ?? '').startsWith(AUDIO_CODECS[found[1]])
      && sampleRate >= LIMITS.audio.rates[0] && sampleRate <= LIMITS.audio.rates[1] && size <= FILE_LIMIT) {
    return [await readLimited(path, source), found[1]];  // already fits: sent unchanged
  }
  const tmp = await tempDir();
  try {
    await convert(['-i', path, '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '16000', '-c:a', 'flac', tmp.join('audio.flac')]);
    return [await readLimited(tmp.join('audio.flac'), source), 'flac'];
  } finally { await tmp.done(); }
}

const even = n => Math.max(2, Math.floor(n / 2) * 2);
function videoSize(width, height, side, pixels) {
  const V = LIMITS.video;
  let scale = Math.min(1, side / Math.max(width, height), Math.sqrt(pixels / (width * height)));
  if (Math.min(width, height) * scale < V.minSide) {
    scale = V.minSide / Math.min(width, height);
    if (Math.max(width, height) * scale > V.maxSide) throw new RangeError(`The video is ${width}x${height}; its aspect ratio is too extreme to fit ${V.minSide}-${V.maxSide} pixels a side. Crop it first.`);
  }
  const f = scale > 1 ? Math.ceil : x => x;
  return [even(f(width * scale)), even(f(height * scale))];
}

// The client sends video at most 480p: the model reads each frame at about 0.2 MP, and on Perception Test
// (12-04, 600 clips) 480p 15 fps scored within noise of the originals at an eighth of the bytes.
const SEND_PIXELS = 854 * 480;
const LADDER = [[854, 854 * 480, 15, 28], [640, 640 * 360, 10, 30]];   // side, pixels, fps, CRF

async function prepareVideo(path, source) {
  const found = sniff(await head(path, 64));
  if (!(await hasFfmpeg())) {
    if (!found || found[0] !== 'video') throw new TypeError(`${label(source)} is not MP4, MOV, WebM or MKV. Install ffmpeg to have the client convert it.`);
    return [await readLimited(path, source, ' Install ffmpeg to have the client compress it.'), found[1]];
  }
  const info = await probe(path) ?? {};
  const streams = info.streams ?? [];
  const stream = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!stream) throw new TypeError(`${label(source)} has no video that ffmpeg can read`);
  const seconds = duration(info, stream);
  checkSeconds(seconds, LIMITS.video.seconds, 'video', source);
  let width = Number(stream.width ?? 0), height = Number(stream.height ?? 0);
  const fps = rate(stream.avg_frame_rate) || rate(stream.r_frame_rate);
  const V = LIMITS.video;
  const size = (await (await fsp()).stat(path)).size;
  if (found?.[0] === 'video' && V.codecs.includes(stream.codec_name) && Math.min(width, height) >= V.minSide
      && Math.max(width, height) <= V.maxSide && width * height <= Math.min(V.maxPixels, SEND_PIXELS) && fps <= V.maxFps && size <= FILE_LIMIT) {
    return [await readLimited(path, source), found[1]];  // 480p or less and fits: sent unchanged
  }
  // Shown size: ffmpeg turns rotated (portrait phone) video upright while converting.
  const rotation = Number((stream.side_data_list ?? []).find(d => d.rotation !== undefined)?.rotation ?? stream.tags?.rotate ?? 0);
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  const sound = streams.some(s => s.codec_type === 'audio');
  const budget = FILE_LIMIT * 8 * 0.92 / Math.max(seconds, 0.5) / 1000 - (sound ? 48 : 0);
  const tmp = await tempDir();
  try {
    for (const [side, pixels, topRate, crf] of LADDER) {
      const [w, h] = videoSize(width, height, side, pixels);
      const kbps = Math.max(100, Math.min(4000, Math.floor(budget)));
      const out = tmp.join('video.mp4');
      await convert(['-i', path, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
        '-vf', `scale=${w}:${h}:flags=lanczos,fps=${Math.min(fps || topRate, topRate)},format=yuv420p`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-maxrate', `${kbps}k`, '-bufsize', `${2 * kbps}k`,
        '-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', '48k', '-movflags', '+faststart', out]);
      if ((await (await fsp()).stat(out)).size <= FILE_LIMIT) return [await readLimited(out, source), 'mp4'];
    }
    throw new RangeError(`${label(source)} could not be compressed below 16 MiB`);
  } finally { await tmp.done(); }
}

// ---------------------------------------------------------------- assets

async function guessKind(path) {
  const sharp = await loadSharp();
  if (sharp) { try { await sharp(path).metadata(); return 'image'; } catch {} }
  if (await hasFfmpeg()) {
    const kinds = new Set((await probe(path))?.streams?.filter(s => !s.disposition?.attached_pic).map(s => s.codec_type) ?? []);
    if (kinds.has('video')) return 'video';
    if (kinds.has('audio')) return 'audio';
  }
  return null;
}

function rawAsset(bytes, source, type, format) {
  const found = sniff(bytes);
  if (!found && !(type && format)) {
    throw new TypeError(`${label(source)} is not a supported file: images PNG or JPEG; audio WAV, FLAC or MP3; video MP4, MOV, WebM or MKV`);
  }
  const [kind, sniffed] = found ?? [type, format];
  if (type && type !== kind) throw new TypeError(`${label(source)} is ${kind}, not ${type}`);
  const fmt = format ?? sniffed;
  if (!FORMATS[kind].includes(fmt)) throw new TypeError(`${kind} format must be one of ${FORMATS[kind].join(', ')}, got ${fmt}`);
  return {type: kind, format: fmt, data_base64: Buffer.from(bytes).toString('base64')};
}

/** An asset for a path, an http(s) URL or bytes. The type comes from the file unless given. With prepare (the
 * default) the file is converted when the API would not accept it as it is; with {prepare: false} the bytes are
 * sent exactly as given. */
export async function asset(source, type, {format, prepare = true} = {}) {
  if (type != null && !FORMATS[type]) throw new TypeError(`type must be image, audio or video, got ${type}`);
  if (!prepare) return rawAsset(await readSource(source), source, type, format);
  const {path, done} = await local(source);
  try {
    const found = sniff(await head(path, 64));
    const kind = type ?? found?.[0] ?? await guessKind(path);
    if (!kind) throw new TypeError(`${label(source)} is not an image, audio or video file the client can read`);
    if (type && found && found[0] !== type && !(type === 'audio' && found[0] === 'video')) {
      throw new TypeError(`${label(source)} is ${found[0]}, not ${type}`);
    }
    const [data, fmt] = await {image: prepareImage, audio: prepareAudio, video: prepareVideo}[kind](path, source);
    return {type: kind, format: fmt, data_base64: Buffer.from(data).toString('base64')};
  } finally { await done(); }
}

function typed(type) {
  return (source, options) => isBytes(source) && typeof options === 'string'
    ? rawAsset(new Uint8Array(source), source, type, options)   // image(bytes, 'jpg'): synchronous and unchanged, as before
    : asset(source, type, options ?? {});
}
/** An image: upright, within the limits, as PNG or JPEG. image(bytes, 'jpg') returns the bytes unchanged at once;
 * any other call returns a Promise. */
export const image = typed('image');
/** A recording; a video file gives its soundtrack. audio(bytes, 'mp3') returns the bytes unchanged at once. */
export const audio = typed('audio');
/** A video, read with its soundtrack. video(bytes, 'mp4') returns the bytes unchanged at once. */
export const video = typed('video');

/** The contents of a text file or http(s) URL, for use in state. */
export async function text(source) {
  return new TextDecoder().decode(await readSource(source, REQUEST_LIMIT));
}

function multipart(body) {
  const form = new FormData();
  const assets = {};
  const files = [];
  let size = 0;
  Object.entries(body.assets).forEach(([ref, {data_base64, ...rest}], n) => {
    assets[ref] = {...rest, part: `file-${n}`};
    const blob = new Blob([Buffer.from(data_base64, 'base64')]);
    size += blob.size;
    files.push([`file-${n}`, blob, `${rest.type}-${n}.${rest.format}`]);
  });
  const request = new Blob([JSON.stringify({...body, assets})], {type: 'application/json'});
  form.append('request', request);
  for (const [name, blob, filename] of files) form.append(name, blob, filename);
  return {data: form, size: size + request.size};
}

export const noul = (instructions, criteria) => ({type:'noul', instructions, criteria});
export const choice = (instructions, criteria) => ({
  type: 'choice', instructions,
  criteria: Array.isArray(criteria) ? Object.fromEntries(criteria.map(label => [label, ''])) : criteria,
});
export const score = (instructions, criteria) => ({type:'score', instructions, criteria});
export const span = instructions => ({type:'span', instructions});
export const box = instructions => ({type:'box', instructions});
