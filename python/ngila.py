"""Minimal server-side Ngila client. Uses the Python standard library.

Media inputs: image(), audio() and video() take a file path, an http(s) URL, bytes or a binary file object.
Paths are read and URLs are downloaded on this machine; the API itself accepts only the file bytes.

The client prepares each file so the API accepts it, and leaves a file that already fits unchanged:
- Images (needs Pillow: pip install pillow; HEIC also needs pillow-heif): turned upright by their EXIF
  orientation, scaled to fit the limits with the aspect ratio kept, and converted to PNG or JPEG.
- Audio and video (needs ffmpeg and ffprobe on PATH): converted when the format, codec, frame size, frame
  rate or file size is outside the limits. Audio becomes 16 kHz mono FLAC; video becomes H.264 MP4 with
  its soundtrack as 16 kHz mono AAC.
Nothing is cut: a recording or video outside 0.5 to 120 seconds raises ValueError. Without Pillow or
ffmpeg, a file is sent as it is, and one that is checked locally and found outside the limits raises
ValueError. Pass prepare=False to send the bytes exactly as given.

text() reads a text file or URL into a string for state.
"""
import asyncio
import base64
import json
import math
import os
import shutil
import struct
import subprocess
import tempfile
import uuid
from contextlib import contextmanager
from urllib.error import HTTPError
from urllib.request import Request, urlopen

__version__ = "0.1.0"
HOMEPAGE = "https://ngila.ai"

FILE_LIMIT = 16 * 1024 * 1024      # per image, audio or video file the API receives
REQUEST_LIMIT = 32 * 1024 * 1024   # whole request body
INPUT_LIMIT = 1024 * 1024 * 1024   # an input file the client reads or downloads before preparing it
DOWNLOAD_TIMEOUT = 60
FORMATS = {
    "image": ("png", "jpg"),
    "audio": ("wav", "flac", "mp3"),
    "video": ("mp4", "mov", "webm", "mkv"),
}
# API limits (inclusive)
IMAGE_MIN_SIDE, IMAGE_MAX_SIDE = 280, 1568
IMAGE_MIN_PIXELS, IMAGE_MAX_PIXELS = 78_400, 2_458_624
IMAGE_READ_PIXELS = 1_638_400        # the model reads an image at up to this many pixels
AUDIO_SECONDS = (0.5, 120.0)
AUDIO_RATES = (8_000, 48_000)
VIDEO_SECONDS = (0.5, 120.0)
VIDEO_MIN_SIDE, VIDEO_MAX_SIDE = 128, 1280
VIDEO_MAX_PIXELS = 1280 * 720
VIDEO_MAX_FPS = 30.0
VIDEO_CODECS = ("h264", "hevc", "vp8", "vp9", "mpeg4")
AUDIO_CODECS = {"wav": "pcm_", "flac": "flac", "mp3": "mp3"}
HEIF_BRANDS = (b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"hevm", b"hevs", b"mif1", b"msf1", b"avif", b"avis")   # HEIC / AVIF photos
# what the client converts a video to
# The client sends video at most 480p: the model reads each frame at about 0.2 MP, and on Perception Test
# (12-04, 600 clips) 480p 15 fps scored within noise of the originals at an eighth of the bytes.
VIDEO_SEND_PIXELS = 854 * 480
VIDEO_LADDER = ((854, 854 * 480, 15, 28), (640, 640 * 360, 10, 30))   # side, pixels, fps, CRF


def sniff(data):
    """(type, format) of a file the API accepts, from its first bytes, or None."""
    head = bytes(data[:64])
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image", "png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image", "jpg"
    if head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return "audio", "wav"
    if head[:4] == b"fLaC":
        return "audio", "flac"
    if head[:3] == b"ID3" or (len(head) > 1 and head[0] == 0xFF and head[1] & 0xE0 == 0xE0 and head[1] & 0x06):
        return "audio", "mp3"
    if head[4:8] == b"ftyp" and head[8:12] not in (b"M4A ", b"M4B ", b"M4P ") + HEIF_BRANDS:
        return "video", "mov" if head[8:10] == b"qt" else "mp4"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return "video", "webm" if b"webm" in head else "mkv"
    return None


def _is_url(source):
    return isinstance(source, str) and source.lower().startswith(("http://", "https://"))


def _name(source):
    return repr(os.fspath(source)) if isinstance(source, (str, os.PathLike)) else "the file"


def _mib(n):
    return f"{n / 1048576:.1f} MiB"


@contextmanager
def _local(source):
    """A filesystem path holding the source: the path itself, or a temporary copy of bytes, a file object or a
    downloaded URL (removed afterwards)."""
    if isinstance(source, (str, os.PathLike)) and not _is_url(source):
        path = os.fspath(source)
        if os.path.getsize(path) > INPUT_LIMIT:
            raise ValueError(f"{_name(source)} is larger than {_mib(INPUT_LIMIT)}")
        yield path
        return
    handle = tempfile.NamedTemporaryFile(prefix="ngila-", delete=False)
    try:
        with handle:
            if isinstance(source, (bytes, bytearray, memoryview)):
                if len(source) > INPUT_LIMIT:
                    raise ValueError(f"the file is larger than {_mib(INPUT_LIMIT)}")
                handle.write(source)
            elif hasattr(source, "read") or _is_url(source):
                stream = source if hasattr(source, "read") else urlopen(
                    Request(source, headers={"User-Agent": "ngila-python"}), timeout=DOWNLOAD_TIMEOUT)
                total = 0
                while chunk := stream.read(1 << 20):
                    total += len(chunk)
                    if total > INPUT_LIMIT:
                        raise ValueError(f"{_name(source)} is larger than {_mib(INPUT_LIMIT)}")
                    handle.write(chunk)
                if stream is not source:
                    stream.close()
            else:
                raise TypeError("expected a path, an http(s) URL, bytes or a binary file object")
        yield handle.name
    finally:
        os.unlink(handle.name)


def read_source(source, limit=FILE_LIMIT):
    """The bytes of a path, an http(s) URL, bytes or a binary file object; at most `limit` bytes."""
    with _local(source) as path:
        if os.path.getsize(path) > limit:
            raise ValueError(f"{_name(source)} is larger than {_mib(limit)}")
        with open(path, "rb") as handle:
            return handle.read()


def _head(path, n=64):
    with open(path, "rb") as handle:
        return handle.read(n)


# ---------------------------------------------------------------- images

def _pil():
    try:
        from PIL import Image, ImageOps
    except ImportError:
        return None
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
    except ImportError:
        pass
    return Image, ImageOps


def image_size(data):
    """(width, height) from a PNG or JPEG header, or None. Ignores EXIF orientation (the limits are symmetric)."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        return struct.unpack(">II", data[16:24])
    if data[:3] == b"\xff\xd8\xff":
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                height, width = struct.unpack(">HH", data[i + 5:i + 9])
                return width, height
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                i += 2
                continue
            i += 2 + struct.unpack(">H", data[i + 2:i + 4])[0]
    return None


def _image_scale(width, height):
    """The factor that brings an image within the limits, read size included; 1 when it already fits.
    Only uniform scaling: Box coordinates stay fractions of the same picture. An image whose aspect ratio
    cannot fit (wider or taller than 1568:280, 5.6:1) raises ValueError instead of being padded."""
    scale = min(1.0, IMAGE_MAX_SIDE / max(width, height), math.sqrt(IMAGE_READ_PIXELS / (width * height)))
    if scale == 1.0 and (min(width, height) < IMAGE_MIN_SIDE or width * height < IMAGE_MIN_PIXELS):
        scale = max(IMAGE_MIN_SIDE / min(width, height), math.sqrt(IMAGE_MIN_PIXELS / (width * height)))
    w, h = round(width * scale), round(height * scale)
    if not (IMAGE_MIN_SIDE <= min(w, h) and max(w, h) <= IMAGE_MAX_SIDE and w * h >= IMAGE_MIN_PIXELS):
        raise ValueError(f"the image is {width}x{height}; its aspect ratio is too extreme to fit "
                         f"{IMAGE_MIN_SIDE}-{IMAGE_MAX_SIDE} pixels a side without padding. Crop it first.")
    return scale


def _check_image(width, height, source):
    if not (IMAGE_MIN_SIDE <= width <= IMAGE_MAX_SIDE and IMAGE_MIN_SIDE <= height <= IMAGE_MAX_SIDE
            and IMAGE_MIN_PIXELS <= width * height <= IMAGE_MAX_PIXELS):
        raise ValueError(f"{_name(source)} is {width}x{height}; each side must be {IMAGE_MIN_SIDE}-{IMAGE_MAX_SIDE} "
                         "pixels. Install Pillow (pip install pillow) to have the client resize it.")


def _prepare_image(path, source):
    data_head = _head(path, 1 << 16)
    found = sniff(data_head)
    pil = _pil()
    if pil is None:
        if found is None or found[0] != "image":
            raise ValueError(f"{_name(source)} is not PNG or JPEG. Install Pillow (pip install pillow) to have "
                             "the client convert it.")
        size = image_size(data_head)
        if size:
            _check_image(*size, source)
        return _read_limited(path, source, " Install Pillow (pip install pillow) to have the client shrink it."), found[1]
    Image, ImageOps = pil
    with tempfile.TemporaryDirectory(prefix="ngila-") as tmp:
        try:
            img = Image.open(path)
            img.load()
        except Exception as error:
            # e.g. HEIC without pillow-heif: ffmpeg 7+ can decode it
            if not _ffmpeg():
                raise ValueError(f"{_name(source)} could not be read as an image ({error}). Install pillow-heif "
                                 "for HEIC, or ffmpeg, to have the client convert it.") from None
            decoded = os.path.join(tmp, "image.png")
            _run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", path, "-frames:v", "1", decoded])
            path = decoded
            img = Image.open(path)
            img.load()
            img.format = None   # decoded from another format: re-encode it as JPEG rather than keep the PNG
        return _encode_image(img, path, source, ImageOps, Image)


def _encode_image(img, path, source, ImageOps, Image):
    if getattr(img, "is_animated", False):
        raise ValueError(f"{_name(source)} is animated; send one frame as an image, or send it as a video")
    orientation = img.getexif().get(0x0112, 1)
    upright = ImageOps.exif_transpose(img) if orientation not in (None, 1) else img
    width, height = upright.size
    scale = _image_scale(width, height)
    fmt = {"PNG": "png", "JPEG": "jpg"}.get(img.format)
    if fmt and orientation in (None, 1) and scale == 1.0 and os.path.getsize(path) <= FILE_LIMIT:
        return _read_limited(path, source), fmt     # already fits: sent unchanged
    if scale != 1.0:
        size = (max(1, round(width * scale)), max(1, round(height * scale)))
        upright = upright.resize(size, Image.LANCZOS if scale < 1 else Image.BICUBIC)
    alpha = upright.mode in ("RGBA", "LA", "PA") or (upright.mode == "P" and "transparency" in upright.info)
    out = tempfile.SpooledTemporaryFile()
    if alpha or fmt == "png":
        upright.convert("RGBA" if alpha else "RGB").save(out, "PNG", optimize=True)
        fmt = "png"
    else:
        upright.convert("RGB").save(out, "JPEG", quality=90)
        fmt = "jpg"
    out.seek(0)
    data = out.read()
    if len(data) > FILE_LIMIT:
        raise ValueError(f"{_name(source)} is {_mib(len(data))} after preparation; the limit is 16 MiB")
    return data, fmt


# ---------------------------------------------------------------- audio and video

def _ffmpeg():
    return shutil.which("ffmpeg") and shutil.which("ffprobe")


def _probe(path):
    res = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path],
                         capture_output=True, timeout=120)
    if res.returncode != 0:
        return None
    return json.loads(res.stdout or b"{}")


def _rate(text):
    try:
        num, _, den = str(text or "0").partition("/")
        return float(num) / float(den or 1)
    except (ValueError, ZeroDivisionError):
        return 0.0


def _duration(info, stream):
    for value in (stream.get("duration"), (info.get("format") or {}).get("duration")):
        try:
            if value is not None:
                return float(value)
        except ValueError:
            pass
    return 0.0


def _run(cmd):
    res = subprocess.run(cmd, capture_output=True, timeout=1800)
    if res.returncode != 0:
        raise ValueError("ffmpeg could not convert the file: " + res.stderr.decode(errors="replace").strip()[-300:])


def _read_limited(path, source, hint=""):
    """The file's bytes, or ValueError when it is over the 16 MiB file limit (`hint` says how to fix that)."""
    size = os.path.getsize(path)
    if size > FILE_LIMIT:
        raise ValueError(f"{_name(source)} is {_mib(size)}; the limit is 16 MiB.{hint}")
    with open(path, "rb") as handle:
        return handle.read()


def _check_seconds(seconds, limits, kind, source):
    if not limits[0] <= seconds <= limits[1]:
        raise ValueError(f"{_name(source)} is {seconds:.2f} s long; {kind} must be {limits[0]:g} to {limits[1]:g} "
                         "seconds. Nothing is cut: trim it first.")


def _prepare_audio(path, source):
    found = sniff(_head(path))
    if not _ffmpeg():
        if found is None or found[0] != "audio":
            raise ValueError(f"{_name(source)} is not WAV, FLAC or MP3. Install ffmpeg to have the client convert it.")
        return _read_limited(path, source, " Install ffmpeg to have the client compress it."), found[1]
    info = _probe(path)
    streams = [s for s in (info or {}).get("streams", []) if s.get("codec_type") == "audio"]
    if not streams:
        raise ValueError(f"{_name(source)} has no sound that ffmpeg can read")
    stream = streams[0]
    _check_seconds(_duration(info, stream), AUDIO_SECONDS, "audio", source)
    rate = int(stream.get("sample_rate") or 0)
    if (found and found[0] == "audio" and str(stream.get("codec_name", "")).startswith(AUDIO_CODECS[found[1]])
            and AUDIO_RATES[0] <= rate <= AUDIO_RATES[1] and os.path.getsize(path) <= FILE_LIMIT):
        return _read_limited(path, source), found[1]       # already fits: sent unchanged
    with tempfile.TemporaryDirectory(prefix="ngila-") as tmp:
        out = os.path.join(tmp, "audio.flac")
        _run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", path, "-map", "0:a:0", "-vn", "-sn", "-dn",
              "-ac", "1", "-ar", "16000", "-c:a", "flac", out])
        return _read_limited(out, source), "flac"


def _even(n):
    return max(2, int(n) // 2 * 2)


def _video_size(width, height, side, pixels):
    """Frame size within `side` a side and `pixels` in all, at least VIDEO_MIN_SIDE a side, aspect ratio kept."""
    scale = min(1.0, side / max(width, height), math.sqrt(pixels / (width * height)))
    if min(width, height) * scale < VIDEO_MIN_SIDE:
        scale = VIDEO_MIN_SIDE / min(width, height)
        if max(width, height) * scale > VIDEO_MAX_SIDE:
            raise ValueError(f"the video is {width}x{height}; its aspect ratio is too extreme to fit "
                             f"{VIDEO_MIN_SIDE}-{VIDEO_MAX_SIDE} pixels a side. Crop it first.")
    return _even(math.ceil(width * scale) if scale > 1 else width * scale), \
        _even(math.ceil(height * scale) if scale > 1 else height * scale)


def _prepare_video(path, source):
    found = sniff(_head(path))
    if not _ffmpeg():
        if found is None or found[0] != "video":
            raise ValueError(f"{_name(source)} is not MP4, MOV, WebM or MKV. Install ffmpeg to have the client "
                             "convert it.")
        return _read_limited(path, source, " Install ffmpeg to have the client compress it."), found[1]
    info = _probe(path) or {}
    streams = info.get("streams", [])
    pictures = [s for s in streams if s.get("codec_type") == "video"
                and not (s.get("disposition") or {}).get("attached_pic")]
    if not pictures:
        raise ValueError(f"{_name(source)} has no video that ffmpeg can read")
    stream = pictures[0]
    seconds = _duration(info, stream)
    _check_seconds(seconds, VIDEO_SECONDS, "video", source)
    width, height = int(stream.get("width") or 0), int(stream.get("height") or 0)
    fps = _rate(stream.get("avg_frame_rate")) or _rate(stream.get("r_frame_rate"))
    if (found and found[0] == "video" and stream.get("codec_name") in VIDEO_CODECS
            and VIDEO_MIN_SIDE <= min(width, height) and max(width, height) <= VIDEO_MAX_SIDE
            and width * height <= min(VIDEO_MAX_PIXELS, VIDEO_SEND_PIXELS) and fps <= VIDEO_MAX_FPS
            and os.path.getsize(path) <= FILE_LIMIT):
        return _read_limited(path, source), found[1]       # 480p or less and fits: sent unchanged
    # Shown size: ffmpeg turns rotated (portrait phone) video upright while converting.
    rotation = 0
    for side_data in stream.get("side_data_list") or []:
        rotation = int(float(side_data.get("rotation", 0) or 0)) or rotation
    rotation = rotation or int(float((stream.get("tags") or {}).get("rotate", 0) or 0))
    if rotation % 180:
        width, height = height, width
    has_sound = any(s.get("codec_type") == "audio" for s in streams)
    budget_kbps = FILE_LIMIT * 8 * 0.92 / max(seconds, 0.5) / 1000 - (48 if has_sound else 0)
    with tempfile.TemporaryDirectory(prefix="ngila-") as tmp:
        out = os.path.join(tmp, "video.mp4")
        for side, pixels, top_rate, crf in VIDEO_LADDER:
            w, h = _video_size(width, height, side, pixels)
            rate = min(fps or top_rate, top_rate)
            kbps = max(100, min(4000, int(budget_kbps)))
            cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", path, "-map", "0:v:0", "-map", "0:a:0?",
                   "-sn", "-dn", "-vf", f"scale={w}:{h}:flags=lanczos,fps={rate:g},format=yuv420p",
                   "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
                   "-maxrate", f"{kbps}k", "-bufsize", f"{2 * kbps}k",
                   "-c:a", "aac", "-ac", "1", "-ar", "16000", "-b:a", "48k", "-movflags", "+faststart", out]
            _run(cmd)
            if os.path.getsize(out) <= FILE_LIMIT:
                return _read_limited(out, source), "mp4"
        raise ValueError(f"{_name(source)} could not be compressed below 16 MiB")


# ---------------------------------------------------------------- assets

def _kind(path):
    """image, audio or video for a file the API does not take as it is (WebP, HEIC, M4A, AVI and so on)."""
    pil = _pil()
    if pil is not None:
        try:
            with pil[0].open(path) as img:
                img.verify()
            return "image"
        except Exception:
            pass
    if _ffmpeg():
        info = _probe(path) or {}
        kinds = {s.get("codec_type") for s in info.get("streams", [])
                 if not (s.get("disposition") or {}).get("attached_pic")}
        if "video" in kinds:
            return "video"
        if "audio" in kinds:
            return "audio"
    return None


def asset(source, type=None, format=None, prepare=True):
    """An asset dict for a path, an http(s) URL, bytes or a binary file object.

    The type comes from the file unless given. With prepare (the default), the file is converted when the
    API would not accept it as it is (see the module docstring); with prepare=False the bytes are sent
    exactly as given, with `format` or the format read from the file header."""
    if type is not None and type not in FORMATS:
        raise ValueError(f"type must be image, audio or video, got {type!r}")
    if not prepare:
        data = read_source(source)
        found = sniff(data)
        kind, fmt = found or (type, format)
        if kind is None or fmt is None:
            raise ValueError(f"{_name(source)} is not a supported file: images PNG or JPEG; audio WAV, FLAC or MP3; "
                             "video MP4, MOV, WebM or MKV")
        if type and type != kind:
            raise ValueError(f"{_name(source)} is {kind}, not {type}")
        fmt = format or fmt
        if fmt not in FORMATS[kind]:
            raise ValueError(f"{kind} format must be one of {', '.join(FORMATS[kind])}, got {fmt!r}")
        return {"type": kind, "format": fmt, "data_base64": base64.b64encode(data).decode()}
    with _local(source) as path:
        found = sniff(_head(path))
        kind = type or (found[0] if found else _kind(path))
        if kind is None:
            raise ValueError(f"{_name(source)} is not an image, audio or video file the client can read")
        if type and found and found[0] != type and not (type == "audio" and found[0] == "video"):
            raise ValueError(f"{_name(source)} is {found[0]}, not {type}")
        data, fmt = {"image": _prepare_image, "audio": _prepare_audio, "video": _prepare_video}[kind](path, source)
    return {"type": kind, "format": fmt, "data_base64": base64.b64encode(data).decode()}


def image(source, format=None, prepare=True):
    """An image from a path, URL, bytes or file object: upright, within the limits, as PNG or JPEG."""
    return asset(source, "image", format, prepare)


def audio(source, format=None, prepare=True):
    """A recording from a path, URL, bytes or file object. A video file gives its soundtrack."""
    return asset(source, "audio", format, prepare)


def video(source, format=None, prepare=True):
    """A video from a path, URL, bytes or file object. Its soundtrack is read with the frames."""
    return asset(source, "video", format, prepare)


def text(source, encoding="utf-8"):
    """The contents of a text file or http(s) URL, for use in state."""
    return read_source(source, REQUEST_LIMIT).decode(encoding)


def _multipart(body):
    """The body as multipart/form-data: the JSON request plus one raw file part per asset."""
    boundary = "ngila-" + uuid.uuid4().hex
    request = dict(body, assets={})
    files = []
    for n, (ref, item) in enumerate(body["assets"].items()):
        item = dict(item)
        data = base64.b64decode(item.pop("data_base64"))
        item["part"] = f"file-{n}"
        request["assets"][ref] = item
        files.append((item["part"], f"{item['type']}-{n}.{item['format']}", data))
    chunks = [f'--{boundary}\r\nContent-Disposition: form-data; name="request"\r\n'
              "Content-Type: application/json\r\n\r\n".encode(), json.dumps(request).encode(), b"\r\n"]
    for part, filename, data in files:
        chunks += [f'--{boundary}\r\nContent-Disposition: form-data; name="{part}"; filename="{filename}"\r\n'
                   "Content-Type: application/octet-stream\r\n\r\n".encode(), data, b"\r\n"]
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), "multipart/form-data; boundary=" + boundary


class APIError(HTTPError):
    """An unsuccessful HTTP response. Still an urllib HTTPError, with the API's error fields:
    status (e.g. 413), error_code (e.g. "file_too_large"), param (e.g. 'assets["<clip>"]') and detail (the message)."""

    def __init__(self, error):
        raw = error.read()
        try:
            body = json.loads(raw)
        except ValueError:
            body = {}
        body = body if isinstance(body, dict) else {}
        self.error_code = body.get("code")
        self.param = body.get("param")
        self.detail = body.get("detail") if isinstance(body.get("detail"), str) else raw.decode("utf-8", "replace")
        super().__init__(error.url, error.code, self.detail, error.headers, None)

    def __str__(self):
        return f"HTTP {self.code}" + (f" {self.error_code}" if self.error_code else "") + f": {self.detail}"


class NgilaClient:
    def __init__(self, api_key=None, base_url="https://api.ngila.ai", timeout=100):
        self.api_key = api_key or os.environ["NGILA_API_KEY"]
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def _request(self, path, body=None, affinity=None):
        data, content_type = None, "application/json"
        if body is not None and body.get("assets"):
            data, content_type = _multipart(body)
        elif body is not None:
            data = json.dumps(body).encode()
        if data is not None and len(data) > REQUEST_LIMIT:
            raise ValueError(f"the request is {_mib(len(data))}; the limit is 32 MiB. Send fewer or smaller files.")
        headers = {"Authorization": "Bearer " + self.api_key, "Content-Type": content_type,
                   "User-Agent": "ngila-python"}
        if affinity:
            headers["X-Ngila-Affinity"] = affinity
        request = Request(self.base_url + path, data=data, headers=headers)
        try:
            with urlopen(request, timeout=self.timeout) as response:
                return json.load(response)
        except HTTPError as error:
            raise APIError(error) from None

    def models(self):
        return self._request("/v1/models")

    def system_one(self, state, questions, assets=None, affinity=None):
        """assets maps each reference used in state to an asset dict, a path, an http(s) URL or bytes.
        affinity: optional session or account ID; requests sharing it reuse cached state."""
        body = {"model": "ngila-judge", "state": state, "questions": questions}
        if assets:
            body["assets"] = {ref: item if isinstance(item, dict) else asset(item) for ref, item in assets.items()}
        return self._request("/v1/systemone", body, affinity)

    async def system_one_async(self, state, questions, assets=None, affinity=None):
        return await asyncio.to_thread(self.system_one, state, questions, assets, affinity)


def main():
    import argparse

    parser = argparse.ArgumentParser(description="Ngila Python client")
    parser.add_argument("--version", action="version", version=__version__)
    parser.parse_args()
    print(f"ngila {__version__}\n{HOMEPAGE}")


if __name__ == "__main__":
    main()
